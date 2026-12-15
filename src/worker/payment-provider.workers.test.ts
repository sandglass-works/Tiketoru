import { env, exports } from "cloudflare:workers";
import {
  createExecutionContext,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import app from "./index.ts";
import { apiRouter } from "./api.ts";
import { paymentProvider, type PaymentExports } from "./payment-provider.ts";
import type { mockOptions } from "../payments/settings.ts";
import type { z } from "zod";
import { PaymentUnavailable } from "../payments/provider.ts";
import { signMockNotification } from "../payments/mock-webhook.ts";
import { now } from "../lib/time.ts";
import { ProviderGate } from "../durable/provider-gate.ts";

const bindings: PaymentExports = exports;
function setup(options: z.input<typeof mockOptions> = {}) {
  const mock = bindings.MockPayment;
  if (!mock) throw new Error("テストに模擬決済の束縛がありません");
  const ctx = createExecutionContext();
  const gate = bindings.ProviderGate.getByName(crypto.randomUUID());
  const provider = paymentProvider(
    { ...env, MOCK_PAYMENT_OPTIONS: JSON.stringify({ notificationDelayMs: 60000, ...options }) },
    ctx,
    { MockPayment: mock, ProviderGate: { getByName: () => gate } },
  );
  return { provider, mock, gate, finish: () => waitOnExecutionContext(ctx) };
}
const purchase = () => ({ paymentId: crypto.randomUUID(), amountYen: 3000 });
afterEach(() => vi.restoreAllMocks());

it("成功の通知を署名して固定の受け口へ届け、受信失敗後も同じイベント ID で再配信する", async () => {
  const { provider, mock, finish } = setup();
  const input = purchase();
  expect(await provider.create(input)).toMatchObject({ ...input, kind: "payment", status: "succeeded" });
  const stub = mock.getByName(input.paymentId);
  const events = new Array<string>();
  const receiver = vi.spyOn(app, "fetch").mockImplementation(async (request) => {
    expect(new URL(request.url).pathname).toBe("/api/webhooks/payments/mock");
    const body = await request.text();
    const signature = request.headers.get("Mock-Signature");
    const event = await provider.verifyNotification(body, signature);
    expect(event).toMatchObject({ ...input, status: "succeeded" });
    if (!event || event === "ignored") throw new Error("通知を検証できません");
    events.push(event.providerEventId);
    expect(await provider.verifyNotification(body + " ", signature)).toBeNull();
    return new Response(null, { status: events.length === 1 ? 503 : 204 });
  });
  // 自動リトライの実時間待ちを避けるため、同じ alarm ハンドラを呼び直す。
  await expect(runDurableObjectAlarm(stub)).rejects.toThrow();
  await runInDurableObject(stub, (instance) => instance.alarm());
  expect(receiver).toHaveBeenCalledTimes(2);
  expect(events[0]).toBe(events[1]);
  await finish();
});

it("通知欠落は課金結果を消さず、応答を失った作成も再起動後に手元の ID で照合できる", async () => {
  for (const loseResponse of [false, true]) {
    const { provider, mock, finish } = setup({ loseResponse, notificationLoss: 1 });
    const input = purchase();
    const reply = await provider.create(input);
    expect(reply.kind).toBe(loseResponse ? "unknown" : "payment");
    const stub = mock.getByName(input.paymentId);
    expect(await runDurableObjectAlarm(stub)).toBe(false);
    await evictDurableObject(stub);
    expect(await provider.status(input.paymentId)).toMatchObject({ ...input, status: "succeeded" });
    expect(await provider.create({ ...input, amountYen: 1 })).toEqual({ kind: "rejected", reason: "key_conflict" });
    await finish();
  }
});

it("拒否は確定した失敗となり、処理中だけ取り消せる。同じ作成の再送は初回の応答を返す", async () => {
  for (const outcome of ["failed", "processing"] as const) {
    const { provider, finish } = setup({ outcome, notificationLoss: 1 });
    const input = purchase();
    const receipt = await provider.create(input);
    expect(receipt).toMatchObject({ status: outcome });
    expect(await provider.cancel(input.paymentId)).toMatchObject({
      status: outcome === "processing" ? "canceled" : "failed",
    });
    expect(await provider.create(input)).toEqual(receipt);
    await finish();
  }
});

it("照会で見つからない試行も金額付きの取り消しを先に記録すれば後着の作成で課金されない", async () => {
  const { provider, finish } = setup({ notificationLoss: 1 });
  const input = purchase();
  expect(await provider.status(input.paymentId)).toMatchObject({ reason: "not_found" });
  expect(await provider.cancel(input.paymentId, input.amountYen)).toMatchObject({ ...input, status: "canceled" });
  expect(await provider.create(input)).toMatchObject({ ...input, status: "canceled" });
  await finish();
});

it("同じ返金 ID の並行要求は1回分、金額違い・決済違い・累計超過は拒否する", async () => {
  const { provider, finish } = setup({ notificationLoss: 1 });
  const input = purchase();
  const refund = { ...input, refundId: crypto.randomUUID(), amountYen: 1800 };
  await provider.create(input);
  const [one, two] = await Promise.all([provider.refund(refund), provider.refund(refund)]);
  expect(one).toMatchObject({ ...refund, kind: "refund" });
  expect(two).toEqual(one);
  expect(await provider.refund({ ...refund, amountYen: 500 })).toMatchObject({ reason: "key_conflict" });
  expect(await provider.refund({ ...refund, paymentId: crypto.randomUUID() })).toMatchObject({
    reason: "key_conflict",
  });
  await scheduler.wait(100);
  expect(await provider.refund({ ...refund, refundId: crypto.randomUUID() })).toMatchObject({
    reason: "not_refundable",
  });
  expect(await provider.refund({ ...refund, refundId: crypto.randomUUID(), amountYen: 1200 })).toMatchObject({
    kind: "refund",
  });
  await finish();
});

it("返金受付の応答だけを失っても同じ決済・返金 ID で金額を照合できる", async () => {
  const { provider, finish } = setup({ loseResponse: true, notificationLoss: 1 });
  const input = purchase();
  const refundId = crypto.randomUUID();
  await provider.create(input);
  expect(await provider.refund({ ...input, refundId })).toMatchObject({ kind: "unknown" });
  expect(await provider.status(input.paymentId, refundId)).toMatchObject({ ...input, refundId, kind: "refund" });
  expect(await provider.status(input.paymentId, crypto.randomUUID())).toMatchObject({
    kind: "rejected",
    reason: "not_found",
  });
  await finish();
});

it.each(["枠不足", "模擬の一時停止"])("%s は実際の HTTP 応答で503と Retry-After を返す", async (reason) => {
  const { provider, gate, finish } = setup({ unavailable: reason === "模擬の一時停止" });
  if (reason === "枠不足")
    await runInDurableObject(gate, (_instance, state) => {
      const limiter = new ProviderGate(state, {
        PAYMENT_LIMITS: JSON.stringify({ capacity: 8, perSecond: 20, concurrent: 8 }),
      });
      for (let index = 0; index < 8; index++) expect(limiter.acquire(now().getTime() + 10000)).not.toBeNull();
    });
  const application = apiRouter().get("/payment-test", async (c) => c.json(await provider.create(purchase())));
  const response = await application.request("https://example.com/api/payment-test");
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("5");
  await finish();
});

it("Hono の入口から束縛を使って状態を読める", async () => {
  const application = apiRouter().get("/payment-test", async (c) =>
    c.json(await paymentProvider(c.env, c.executionCtx).status(crypto.randomUUID())),
  );
  const response = await application.fetch(
    new Request("https://example.com/api/payment-test"),
    env,
    createExecutionContext(),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ kind: "rejected", reason: "not_found" });
});

it("設定不足では決済の呼び出しを開始しない", () => {
  expect(() => paymentProvider({}, createExecutionContext())).toThrow(PaymentUnavailable);
});

// 手元5007ms・CI 5023msのうち5秒は実際の打ち切り待ち。応答の上限は7.5秒のまま、後続の照会と終了処理に4.5秒を残す。
it("応答を遅らせると5秒で打ち切り、受け付けた決済は問い合わせで見つかる", async () => {
  const { provider, finish } = setup({ responseDelayMs: 20000, notificationLoss: 1 });
  const input = purchase();
  const start = now().getTime();
  expect(await provider.create(input)).toEqual({ kind: "unknown", reason: "deadline" });
  const elapsed = now().getTime() - start;
  expect(elapsed).toBeGreaterThanOrEqual(4900);
  expect(elapsed).toBeLessThan(7500);
  expect(await provider.status(input.paymentId)).toMatchObject({ ...input, status: "succeeded" });
  await finish();
}, 12_000);

it("古い・未来の署名、鍵違い、壊れた本文を拒否する", async () => {
  const { provider, finish } = setup();
  const secret = env.MOCK_WEBHOOK_SECRET;
  if (!secret) throw new Error("模擬署名のテスト鍵がありません");
  const body = JSON.stringify({
    ...purchase(),
    providerEventId: "event",
    providerPaymentId: "receipt",
    status: "succeeded",
  });
  expect(await provider.verifyNotification(body, await signMockNotification("other", body))).toBeNull();
  expect(await provider.verifyNotification("{}", await signMockNotification(secret, "{}"))).toBeNull();
  for (const offset of [-301000, 301000]) {
    const instant = now().getTime();
    vi.useFakeTimers({ toFake: ["Date"] });
    let signature: string;
    try {
      vi.setSystemTime(instant + offset);
      signature = await signMockNotification(secret, body);
    } finally {
      vi.useRealTimers();
    }
    expect(await provider.verifyNotification(body, signature)).toBeNull();
  }
  await finish();
});
