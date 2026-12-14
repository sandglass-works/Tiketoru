import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { tokenHash } from "../db/member-auth.ts";
import { now } from "../lib/time.ts";
import { signTicket, ticketCookie } from "./admission.ts";
import { SESSION_COOKIE } from "./member.ts";
import app from "./index.ts";
import type { Snapshot } from "../domain/queue.ts";

it("待機中の複数会員に、DB 接続も DO 呼び出しも使わず拠点の写しから返す", async () => {
  const time = now().getTime();
  const performance = crypto.randomUUID();
  const old = { kid: "old", secret: crypto.randomUUID() },
    current = { kid: "current", secret: crypto.randomUUID() };
  const view: Snapshot = { at: time, state: "waiting", rate: 2, bands: [{ bucket: 0, count: 8 }], frontier: null };
  const match = vi.fn(async () => Response.json(view));
  const shard = vi.fn(() => {
    throw new Error("待機中は区画を呼べません");
  });
  const bindings = {
    ...env,
    HYPERDRIVE: undefined,
    ADMISSION_KEYS: JSON.stringify([current, old]),
    queueRuntime: { colo: "local", shard, cache: async () => ({ match, put: vi.fn() }) },
  };
  const get = (session: string, signed: string) =>
    app.request(
      "https://example.com/api/performances/" + performance + "/queue",
      { headers: { Cookie: SESSION_COOKIE + "=" + session + "; " + ticketCookie(performance) + "=" + signed } },
      bindings,
    );
  for (let i = 0; i < 3; i++) {
    const member = crypto.randomUUID(),
      session = crypto.randomUUID();
    const entry = {
      ticket: crypto.randomUUID(),
      score: 0.5,
      joined: time,
      ends: time + 60000,
      performance,
      shard: i,
    };
    const sign = (sessionEnds: number) =>
      signTicket({ ...env, ADMISSION_KEYS: JSON.stringify([old]) }, member, tokenHash(session), sessionEnds, entry);
    const signed = await sign(time + 60000);
    const response = await get(session, signed);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toMatchObject({ state: "waiting", ahead: 8, etaSeconds: 4 });
    expect((await get("another", signed)).status).toBe(401);
    expect((await get(session, await sign(time))).status).toBe(401);
  }
  expect(match).toHaveBeenCalledTimes(3);
  expect(shard).not.toHaveBeenCalled();
});

it("集計時刻が10秒を超えた写しでは入場トークンを発行しない", async () => {
  const time = now().getTime(),
    performance = crypto.randomUUID(),
    member = crypto.randomUUID(),
    ticket = crypto.randomUUID();
  const session = "test-session";
  const signed = await signTicket(env, member, tokenHash(session), time + 60000, {
    ticket,
    score: 0,
    joined: time,
    ends: time + 60000,
    performance,
    shard: 0,
  });
  const admit = vi.fn();
  const snapshot = vi.fn(async () => ({
    at: time - 10001,
    state: "waiting" as const,
    frontier: { ticket, score: 1 },
    bands: [],
    rate: 2,
  }));
  const put = vi.fn();
  const response = await app.request(
    "https://example.com/api/performances/" + performance + "/queue",
    { headers: { Cookie: SESSION_COOKIE + "=" + session + "; " + ticketCookie(performance) + "=" + signed } },
    {
      ...env,
      queueRuntime: {
        colo: "local",
        cache: async () => ({ match: vi.fn(), put }),
        shard: () => ({ admit, join: vi.fn(), joined: vi.fn(), snapshot }),
      },
    },
  );
  expect(response.status).toBe(503);
  expect(response.headers.has("Retry-After")).toBe(true);
  expect(snapshot).toHaveBeenCalledTimes(1);
  expect(put).toHaveBeenCalledTimes(1);
  expect(admit).not.toHaveBeenCalled();
});
