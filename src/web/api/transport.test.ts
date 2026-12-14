import { afterEach, expect, it, vi } from "vitest";
import { apiFetch, retryDelayMs } from "./transport.ts";
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it("秒と HTTP 日時を下限に正のゆらぎを加える", () => {
  expect(retryDelayMs("5", 0, 0)).toBe(5001);
  expect(retryDelayMs(new Date(30000).toUTCString(), 10000, 0.5)).toBe(20501);
  expect(retryDelayMs(null, 0, 0)).toBe(1001);
});
it.each([429, 503])("%i は本文と冪等キーを変えず再試行する", async (status) => {
  vi.useFakeTimers();
  const calls: Request[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    calls.push(request);
    return calls.length === 1
      ? new Response(null, { status, headers: { "Retry-After": "5" } })
      : Response.json({ ok: true });
  });
  const result = apiFetch("https://example.com/api/orders", {
    method: "POST",
    body: '{"holdId":"hold"}',
    headers: { "Idempotency-Key": "same" },
  });
  await vi.advanceTimersByTimeAsync(5000);
  expect(calls).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1001);
  expect((await result).status).toBe(200);
  expect(await Promise.all(calls.map(async (r) => [r.headers.get("Idempotency-Key"), await r.text()]))).toEqual(
    Array(2).fill(["same", '{"holdId":"hold"}']),
  );
});
it("ログインコード発行は自動で再送しない", async () => {
  vi.stubGlobal("location", { origin: "https://example.com" });
  const request = vi.fn(async () => Response.json({ code: "unavailable", title: "利用できません" }, { status: 503 }));
  vi.stubGlobal("fetch", request);
  await expect(apiFetch("https://example.com/api/auth/login-codes", { method: "POST" })).rejects.toMatchObject({
    code: "unavailable",
  });
  expect(request).toHaveBeenCalledTimes(1);
});
