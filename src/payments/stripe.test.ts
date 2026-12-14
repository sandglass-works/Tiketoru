import Stripe from "stripe";
import { afterEach, expect, it, vi } from "vitest";
import { now } from "../lib/time.ts";
import { guardedProvider, PaymentUnavailable } from "./provider.ts";
import { stripeOperations, type StripeAttempt } from "./stripe.ts";

const settings = { key: "sk_test_dummy", secret: "dummy-signing-secret", live: false, origin: "https://example.com" };
const paymentId = crypto.randomUUID(),
  refundId = crypto.randomUUID(),
  amountYen = 1500;
const session = {
  id: "cs_dummy",
  object: "checkout.session",
  metadata: { integration: "tiketoru" },
  mode: "payment",
  livemode: false,
  client_reference_id: paymentId,
  currency: "jpy",
  amount_total: amountYen,
  status: "open",
  payment_status: "unpaid",
  payment_intent: null,
  url: "https://example.com/checkout",
};
const paid = { ...session, status: "complete", payment_status: "paid", payment_intent: "pi_dummy", url: null };
const receipt = {
  id: "re_dummy",
  payment_intent: "pi_dummy",
  amount: amountYen,
  currency: "jpy",
  metadata: { refundId },
  status: "succeeded",
};
const purchase = { paymentId, amountYen };
function setup(known = true) {
  const attempt: StripeAttempt = {
    orderId: crypto.randomUUID(),
    createdAt: now(),
    expiresAt: new Date(now().getTime() + 600000),
    providerPaymentId: known ? session.id : null,
    amountYen,
    lookupAfter: null,
  };
  const first = vi.fn(async () => now());
  const advance = vi.fn(async (_id: string, _previous: string | null, next: string | null) => {
    attempt.lookupAfter = next;
  });
  const acquire = vi.fn<() => Promise<string | null>>().mockResolvedValue("lease");
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("予定外の通信"));
  const provider = guardedProvider(
    { acquire, release: async () => {} },
    stripeOperations(settings, { attempt: async () => attempt, advance, remember: async () => {}, startRefund: first }),
    () => {},
  );
  const reply = (body: unknown, status = 200) => network.mockResolvedValueOnce(Response.json(body, { status }));
  return { provider, attempt, acquire, network, reply, first };
}
afterEach(() => vi.restoreAllMocks());

it("Checkout を JPY・カードに限定し、決済 ID を冪等キーにして会員に URL を返す", async () => {
  const { provider, network, acquire, reply, attempt } = setup(false);
  reply(session);
  expect(await provider.create(purchase)).toMatchObject({
    ...purchase,
    kind: "payment",
    status: "requires_action",
    nextAction: session.url,
  });
  const [url, init] = network.mock.calls[0] ?? [];
  expect(new URL(String(url)).pathname).toBe("/v1/checkout/sessions");
  expect(new Headers(init?.headers).get("idempotency-key")).toBe(paymentId);
  const params = new URLSearchParams(String(init?.body));
  expect(params.get("client_reference_id")).toBe(paymentId);
  expect(params.get("allowed_payment_method_types[0]")).toBe("card");
  expect(params.get("line_items[0][price_data][currency]")).toBe("jpy");
  expect(params.get("success_url")).toBe(settings.origin + "/api/orders/" + attempt.orderId);
  expect(acquire).toHaveBeenCalledTimes(1);
});

it("作成応答を失っても再送せず、別の注文を飛ばして次のページで同じ Session を回収する", async () => {
  const { provider, network, reply, attempt } = setup(false);
  network.mockRejectedValueOnce(Object.assign(new Error("接続が切れました"), { code: "ECONNRESET" }));
  expect(await provider.create(purchase)).toMatchObject({ kind: "unknown" });
  reply({ data: [{ ...session, id: "cs_other", client_reference_id: crypto.randomUUID() }], has_more: true });
  expect(await provider.status(paymentId)).toMatchObject({ kind: "unknown" });
  expect(attempt.lookupAfter).toContain("cs_other");
  reply({ data: [paid], has_more: false });
  expect(await provider.status(paymentId)).toMatchObject({ providerPaymentId: session.id, status: "succeeded" });
  expect(new URL(String(network.mock.calls.at(-1)?.[0])).searchParams.get("starting_after")).toBe("cs_other");
  expect(network.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "GET", "GET"]);
});

it("期限前の空の一覧は結果不明、期限後は先頭から探索し終えてから未作成にする", async () => {
  const { provider, reply, attempt, network } = setup(false);
  reply({ data: [], has_more: false });
  expect(await provider.cancel(paymentId, amountYen)).toMatchObject({ kind: "unknown" });
  attempt.lookupAfter = "open:cs_early";
  attempt.expiresAt = new Date(now().getTime() - 120000);
  reply({ data: [{ ...session, id: "cs_other", client_reference_id: crypto.randomUUID() }], has_more: true });
  expect(await provider.cancel(paymentId, amountYen)).toMatchObject({ kind: "unknown" });
  expect(String(network.mock.calls.at(-1)?.[0])).not.toContain("starting_after");
  reply({ data: [], has_more: false });
  expect(await provider.status(paymentId)).toEqual({ kind: "absent", paymentId });
});

it("開いている Session を失効させ、作成済みの試行は同じ Session を取り直す", async () => {
  const { provider, reply, network } = setup();
  reply(session);
  expect(await provider.create(purchase)).toMatchObject({ providerPaymentId: session.id, nextAction: session.url });
  reply(session);
  reply({ ...session, status: "expired", url: null });
  expect(await provider.cancel(paymentId)).toMatchObject({ paymentId, status: "canceled" });
  expect(network.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "GET", "POST"]);
});

it("失効要求と入金が競ったら、3回の HTTP 通信にそれぞれ枠を取り、入金を返す", async () => {
  const { provider, reply, network, acquire } = setup();
  reply(session);
  reply({ error: { type: "invalid_request_error", message: "already complete" } }, 400);
  reply(paid);
  expect(await provider.cancel(paymentId, amountYen)).toMatchObject({ status: "succeeded" });
  expect(network.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    "/v1/checkout/sessions/cs_dummy",
    "/v1/checkout/sessions/cs_dummy/expire",
    "/v1/checkout/sessions/cs_dummy",
  ]);
  expect(acquire).toHaveBeenCalledTimes(3);
});

it("枠不足では送信せず、異なる通貨・金額・決済 ID の Session は失効させない", async () => {
  const { provider, reply, network, acquire } = setup();
  acquire.mockResolvedValueOnce(null);
  await expect(provider.cancel(paymentId)).rejects.toBeInstanceOf(PaymentUnavailable);
  expect(network).not.toHaveBeenCalled();
  for (const mismatch of [
    { currency: "usd" },
    { amount_total: 1 },
    { id: "other" },
    { client_reference_id: crypto.randomUUID() },
    { livemode: true },
  ]) {
    reply({ ...session, ...mismatch });
    expect(await provider.cancel(paymentId)).toMatchObject({ kind: "unknown" });
  }
  expect(network.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
});

it("処理中の返金は完了させず、同じ返金 ID・決済・金額の成功だけを返す", async () => {
  const { provider, reply, network, first } = setup();
  reply(paid);
  reply({ ...receipt, status: "pending" });
  expect(await provider.refund({ ...purchase, refundId })).toMatchObject({ kind: "unknown" });
  const init = network.mock.calls.at(-1)?.[1];
  expect(new Headers(init?.headers).get("idempotency-key")).toBe(refundId);
  expect(new URLSearchParams(String(init?.body)).get("metadata[refundId]")).toBe(refundId);
  for (const changed of [{ amount: 1 }, { payment_intent: "other" }, { metadata: { refundId: "other" } }]) {
    reply(paid);
    reply({ data: [{ ...receipt, ...changed }], has_more: false });
    expect(await provider.status(paymentId, refundId)).toMatchObject({ kind: "unknown" });
  }
  first.mockResolvedValueOnce(new Date(now().getTime() - 86400000));
  reply(paid);
  reply({ data: [receipt], has_more: false });
  expect(await provider.refund({ ...purchase, refundId })).toEqual({
    ...purchase,
    kind: "refund",
    refundId,
    providerRefundId: receipt.id,
  });
  expect(network.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
});

it("署名した生本文だけを受け取り、改ざん・期限切れ・環境違いと対象外通知を区別する", async () => {
  const { provider, network } = setup();
  const event = {
    object: "event",
    id: "evt_dummy",
    type: "checkout.session.completed",
    livemode: false,
    data: { object: paid },
  };
  const body = JSON.stringify(event);
  const headers = new Stripe(settings.key).webhooks;
  const sign = (payload: string, timestamp?: number) =>
    headers.generateTestHeaderStringAsync({
      payload,
      timestamp,
      secret: settings.secret,
      cryptoProvider: Stripe.createSubtleCryptoProvider(),
    });
  const signature = await sign(body);
  expect(await provider.verifyNotification(body, signature)).toEqual({
    ...purchase,
    providerPaymentId: session.id,
    providerEventId: event.id,
    status: "succeeded",
  });
  for (const [raw, header] of [
    [body + " ", signature],
    [body, signature + "x"],
    [body, await sign(body, Math.floor(now().getTime() / 1000) - 310)],
  ] as const)
    expect(await provider.verifyNotification(raw, header)).toBeNull();
  const foreign = JSON.stringify({ ...event, livemode: true }),
    other = JSON.stringify({ ...event, type: "charge.succeeded" });
  expect(await provider.verifyNotification(foreign, await sign(foreign))).toBeNull();
  expect(await provider.verifyNotification(other, await sign(other))).toBe("ignored");
  expect(network).not.toHaveBeenCalled();
});
