import { expect, it, vi } from "vitest";
import { connect } from "./client.ts";
import { opsTarget, verifyTarget } from "./target.ts";

const address = "127.0.0.1:5433";
it("運用の接続先をこの作業場所の開発用 Worker と Compose の DB に限定する", () => {
  const target = opsTarget(5200, address);
  expect(verifyTarget(target, { ...target })).toEqual(target);
  for (const change of [
    { mode: "staging" },
    { mode: "production" },
    { mode: "test" },
    { port: 5201 },
    { worker: "other" },
    { database: "other" },
    { dbPort: 5432 },
    { queues: { ...target.queues, payments: target.queues.outbox } },
  ])
    expect(() => verifyTarget(target, { ...target, ...change })).toThrow();
  expect(() => opsTarget(undefined, address)).toThrow();
  for (const bad of ["", "0.0.0.0:5433", "127.0.0.1:0", "127.0.0.1:65536", "example.com:5433"])
    expect(() => opsTarget(5200, bad)).toThrow();
});

it("異なる相手には資格情報を渡さず、別の URL への転送も受けない", async () => {
  const target = opsTarget(5200, address);
  const send = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ...target, port: 5300 }));
  try {
    await expect(connect(target)).rejects.toThrow("組が違います");
    expect(send).toHaveBeenCalledTimes(1);
    const init = send.mock.calls[0]?.[1];
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).has("Authorization")).toBe(false);
  } finally {
    send.mockRestore();
  }
});
