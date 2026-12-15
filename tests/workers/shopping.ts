import { env, exports } from "cloudflare:workers";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { expect, vi } from "vitest";
import type { Database } from "../../src/db/connection.ts";
import { trialMember } from "../../scripts/load/fixture.ts";
import { SESSION_COOKIE } from "../../src/worker/member.ts";
import entry from "../../src/worker/entry.ts";

export async function member(
  db: Database,
  send = (request: Request) => entry.fetch(request, env, createExecutionContext()),
) {
  const logged = await trialMember(db);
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

type Visitor = Awaited<ReturnType<typeof member>>;

export async function enter(buyers: Visitor | Visitor[], performance: string) {
  const visits = Array.isArray(buyers) ? buyers : [buyers];
  const path = "/performances/" + performance + "/queue";
  // 全員が並んでから境界を配る。1人ずつ入場すると、後の人は先の人の境界のキャッシュが切れるまで待つ。
  for (const visit of visits) {
    expect((await visit(path, "POST", { turnstileToken: "dummy" })).status).toBe(201);
  }
  await runInDurableObject(exports.QueueCoordinator.getByName(performance), (instance) => instance.alarm());
  for (const visit of visits) {
    await vi.waitFor(async () => expect(await (await visit(path)).json()).toMatchObject({ state: "admitted" }), {
      timeout: 4500,
      interval: 250,
    });
  }
}
