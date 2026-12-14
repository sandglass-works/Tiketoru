import { afterEach, expect, it, vi } from "vitest";
import { guardedProvider, PAYMENT_DEADLINE_MS, PaymentUnavailable, type PaymentTransport } from "./provider.ts";

const input = { paymentId: crypto.randomUUID(), amountYen: 2500 };
const accepted = { ...input, kind: "payment", providerPaymentId: "mock-payment", status: "succeeded" };
function setup(send: PaymentTransport["send"]) {
  const acquire = vi.fn<() => Promise<string | null>>().mockResolvedValue("lease");
  const release = vi.fn().mockResolvedValue(undefined);
  const transport = { send: vi.fn(send), verifyNotification: vi.fn() };
  const provider = guardedProvider({ acquire, release }, transport, () => {});
  return { provider, acquire, release, send: transport.send };
}
afterEach(() => vi.restoreAllMocks());

it("未受付と確認できた一時失敗だけ同じ決済 ID と総締切で再送し、再び枠を取る", async () => {
  const { provider, send, acquire, release } = setup(() => Promise.resolve(Response.json(accepted)));
  send.mockResolvedValueOnce(null);
  expect(await provider.create(input)).toEqual(accepted);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  expect(acquire).toHaveBeenCalledTimes(2);
  expect(release).toHaveBeenCalledTimes(2);
});
it("2回とも未受付なら一時停止、枠不足なら1回目も送らない", async () => {
  const { provider, acquire, send } = setup(() => Promise.resolve(null));
  await expect(provider.create(input)).rejects.toBeInstanceOf(PaymentUnavailable);
  expect(send).toHaveBeenCalledTimes(2);
  acquire.mockResolvedValue(null);
  send.mockClear();
  await expect(provider.create(input)).rejects.toBeInstanceOf(PaymentUnavailable);
  expect(send).not.toHaveBeenCalled();
});

it.each([
  () => Promise.resolve(new Response(null, { status: 503 })),
  () => Promise.reject(new Error("応答喪失")),
  () => Promise.resolve(new Response("{")),
  () => Promise.resolve(Response.json({ ...accepted, status: "unexpected" })),
  () => Promise.resolve(Response.json({ ...accepted, paymentId: crypto.randomUUID() })),
  () => Promise.resolve(Response.json({ ...accepted, amountYen: 3000 })),
])("受付後かもしれない失敗や不正な応答は不明を返し、送信は1回", async (send) => {
  const run = setup(send);
  expect(await run.provider.create(input)).toMatchObject({ kind: "unknown" });
  expect(run.send).toHaveBeenCalledTimes(1);
});

it("枠を待っている間に締切に達すれば、遅れて枠が届いても送信しない", async () => {
  const controller = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
  const { provider, acquire, send } = setup(() => Promise.resolve(null));
  let open = (_lease: string) => {};
  acquire.mockReturnValue(
    new Promise<string>((resolve) => {
      open = resolve;
    }),
  );
  const result = provider.create(input);
  controller.abort();
  open("late");
  await expect(result).rejects.toBeInstanceOf(PaymentUnavailable);
  expect(send).not.toHaveBeenCalled();
});

it("応答ヘッダが届いても本文が止まれば同じ5秒の締切で結果不明を返す", async () => {
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
  let start = () => {};
  const reading = new Promise<void>((resolve) => {
    start = resolve;
  });
  const run = setup((_command, signal) => {
    expect(signal).toBe(controller.signal);
    const body = new ReadableStream({
      pull(stream) {
        start();
        signal.addEventListener("abort", () => stream.error(new Error("期限切れ")), { once: true });
      },
    });
    return Promise.resolve(new Response(body));
  });
  const result = run.provider.create(input);
  await reading;
  controller.abort();
  expect(await result).toEqual({ kind: "unknown", reason: "deadline" });
  expect(timeout).toHaveBeenCalledExactlyOnceWith(PAYMENT_DEADLINE_MS);
  expect(PAYMENT_DEADLINE_MS).toBe(5000);
  expect(run.send).toHaveBeenCalledTimes(1);
  expect(run.release).toHaveBeenCalledTimes(1);
});
