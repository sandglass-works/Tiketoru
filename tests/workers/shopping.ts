import { env, exports } from "cloudflare:workers";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { expect, vi } from "vitest";
import type { Database } from "../../src/db/connection.ts";
import { issueCode, exchangeCode } from "../../src/db/member-auth.ts";
import { SESSION_COOKIE } from "../../src/worker/member.ts";
import entry from "../../src/worker/entry.ts";

export async function member(
  db: Database,
  send = (request: Request) => entry.fetch(request, env, createExecutionContext()),
) {
  const email = crypto.randomUUID() + "@example.com",
    secret = crypto.randomUUID();
  const code = await issueCode(db, email, secret);
  if (!code) throw new Error("ログインコードが必要です");
  const logged = await exchangeCode(db, email, code, secret);
  if (!logged) throw new Error("ログインが必要です");
  let cookie = SESSION_COOKIE + "=" + logged.token;
  const visit = async (path: string, method = "GET", body?: unknown, key: string = crypto.randomUUID()) => {
    const origin = "https://example.com";
    const res = await send(
      new Request(origin + "/api" + path, {
        method,
        headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/json", "Idempotency-Key": key },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    const pair = res.headers.get("Set-Cookie")?.split(";")[0];
    if (pair)
      cookie = [...cookie.split("; ").filter((value) => value.split("=")[0] !== pair.split("=")[0]), pair].join("; ");
    return res;
  };
  return Object.assign(visit, { id: logged.member.id, token: logged.token, cookie: () => cookie });
}

export function siteverify() {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ success: true, hostname: "example.com" }));
}
export async function enter(visit: Awaited<ReturnType<typeof member>>, performance: string) {
  const path = "/performances/" + performance + "/queue";
  expect((await visit(path, "POST", { turnstileToken: "dummy" })).status).toBe(201);
  await runInDurableObject(exports.QueueCoordinator.getByName(performance), (instance) => instance.alarm());
  await vi.waitFor(async () => expect(await (await visit(path)).json()).toMatchObject({ state: "admitted" }), {
    timeout: 4500,
    interval: 250,
  });
}
