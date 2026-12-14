import { env } from "cloudflare:workers";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import type {} from "../../tests/db/worker-context.ts";
import { z } from "zod";
import app from "./index.ts";
import { apiRouter, type ApiBindings } from "./api.ts";
import { memberCreate } from "./member-create.ts";
import { outbox } from "../db/schema/settlement.ts";

const origin = "https://example.com";
const email = "test@example.com";
const codeBody = { email, turnstileToken: "dummy" };
const workersDb = inject("workerDatabaseUrl");
const bindings: ApiBindings = env;

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(origin + "/api" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, ...headers },
    body: JSON.stringify(body),
  });
}
async function expectProblem(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("Content-Type")).toContain("application/problem+json");
  expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  const body = z
    .strictObject({ type: z.string(), title: z.string().min(1), status: z.number(), code: z.string() })
    .parse(await res.json());
  expect([body.type, body.status, body.code]).toEqual(["/problems/" + code.replaceAll("_", "-"), status, code]);
}
function siteverify(body: unknown) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(body));
}
afterEach(() => {
  vi.restoreAllMocks();
});

it("障害ログは登録ルートを使い、実 URL・メール・認証値・Cookie・例外文を伏せる", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const app = apiRouter().post("/records/:id", async (c) => {
    throw Object.assign(new Error(await c.req.text()), { overloaded: true });
  });
  const response = await app.request(
    post("/records/" + email + "?filter=query-secret", codeBody, {
      Cookie: "session=cookie-secret",
      Authorization: "Bearer token-secret",
    }),
    undefined,
    bindings,
  );
  expect(response.status).toBe(503);
  expect(log.mock.calls).toEqual([
    [{ event: "operation_failed", reason: "overloaded", route: "/api/records/:id", status: 503 }],
  ]);
});

it("ウィジェットには環境ごとの公開設定だけを返す", async () => {
  const get = (config: ApiBindings) => app.request(origin + "/api/auth/challenge", {}, config);
  expect(await (await get(bindings)).json()).toEqual({ local: true, siteKey: "", login: "", queue: "" });
  const hosted = {
    ...bindings,
    TURNSTILE_ACTION: "login",
    QUEUE_TURNSTILE_ACTION: "queue",
    TURNSTILE_SITE_KEY: "public-example",
  };
  expect(await (await get(hosted)).json()).toEqual({
    local: false,
    siteKey: "public-example",
    login: "login",
    queue: "queue",
  });
  await expectProblem(await get({ ...hosted, TURNSTILE_SITE_KEY: "" }), 503, "unavailable");
});

it("別オリジン・Origin 欠落は本文を読む前に403にする", async () => {
  for (const path of ["/auth/login-codes", "/auth/sessions", "/auth/sessions/current"]) {
    for (const other of [null, "https://other.example.com", "null"]) {
      const headers = new Headers({ "Content-Type": "text/plain" });
      if (other !== null) headers.set("Origin", other);
      const response = await app.request(
        origin + "/api" + path,
        { method: path.endsWith("current") ? "DELETE" : "POST", headers },
        bindings,
      );
      await expectProblem(response, 403, "forbidden");
    }
  }
});

it("JSON の種類・形・長さを調べ、認証前の入力エラーをそろえる", async () => {
  const request = (body: string, type: string) =>
    app.request(
      origin + "/api/auth/login-codes",
      { method: "POST", headers: { Origin: origin, "Content-Type": type }, body },
      bindings,
    );
  await expectProblem(await request("{}", "text/plain"), 415, "json_required");
  for (const input of [
    "{",
    JSON.stringify({ email }),
    JSON.stringify({ ...codeBody, email: "invalid" }),
    JSON.stringify({ ...codeBody, turnstileToken: "x".repeat(2049) }),
  ])
    await expectProblem(await request(input, "application/json"), 400, "invalid_input");
  await expectProblem(await request("x".repeat(70_000), "application/json"), 413, "too_large");
  await expectProblem(await app.request(origin + "/api/me", {}, bindings), 401, "unauthenticated");
});

it("Turnstile のホスト・操作・不正なトークンを拒み、障害とメール未接続は503にする", async () => {
  const settings = { ...bindings, TURNSTILE_HOSTNAME: "example.com", TURNSTILE_ACTION: "login" };
  const issue = (config: ApiBindings = settings) => app.fetch(post("/auth/login-codes", codeBody), config);
  const spy = siteverify({ success: false });
  await expectProblem(await issue(), 403, "forbidden");
  for (const fields of [
    { hostname: "other.example.com", action: "login" },
    { hostname: "example.com", action: "other" },
  ]) {
    spy.mockResolvedValueOnce(Response.json({ success: true, ...fields }));
    await expectProblem(await issue(), 403, "forbidden");
  }
  spy.mockRejectedValueOnce(new Error("検証サービスの一時障害"));
  const down = await issue();
  expect(down.headers.get("Retry-After")).toBe("5");
  await expectProblem(down, 503, "unavailable");
  spy.mockClear();
  await expectProblem(await issue({ ...settings, MAIL_MODE: "unavailable" }), 503, "unavailable");
  expect(spy).not.toHaveBeenCalled();
});

describe.skipIf(!workersDb)("workerd から実 DB を使う会員 API", () => {
  async function login(address: string) {
    const visit = siteverify({ success: true, hostname: "example.com" });
    const mail = vi.spyOn(console, "info").mockImplementation(() => {});
    const issued = await app.fetch(post("/auth/login-codes", { ...codeBody, email: address }), bindings);
    expect(issued.status).toBe(202);
    expect(visit).toHaveBeenCalledWith(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      expect.objectContaining({ method: "POST" }),
    );
    const code: unknown = mail.mock.calls[0]?.[1];
    expect(code).toMatch(/^\d{6}$/);
    const exchanged = await app.fetch(post("/auth/sessions", { email: address, code }), bindings);
    expect(exchanged.status).toBe(204);
    expect(exchanged.headers.get("Cache-Control")).toBe("private, no-store");
    const cookie = exchanged.headers.get("set-cookie") ?? "";
    for (const attr of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age=28800"])
      expect(cookie).toContain(attr);
    const pair = cookie.split(";")[0];
    if (!pair) throw new Error("セッション Cookie がありません");
    mail.mockRestore();
    visit.mockRestore();
    return pair;
  }

  it("本人情報はセッションから取得し、流量上限と失効を入口で検査する", async () => {
    const cookie = await login(email);
    const read = (config: ApiBindings) => app.request(origin + "/api/me", { headers: { Cookie: cookie } }, config);
    const me = await read(bindings);
    const member = z
      .object({ id: z.uuid(), email: z.email() })
      .strict()
      .parse(await me.json());
    expect(member.email).toBe(email);
    expect(me.headers.get("Cache-Control")).toBe("private, no-store");
    const limit = vi.fn().mockResolvedValue({ success: false });
    const limited = await read({ ...bindings, MEMBER_LIMIT: { limit } });
    expect(limit).toHaveBeenCalledWith({ key: member.id });
    expect(limited.headers.get("Retry-After")).toBe("60");
    await expectProblem(limited, 429, "rate_limited");
    const logout = await app.request(
      origin + "/api/auth/sessions/current",
      { method: "DELETE", headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/json" } },
      bindings,
    );
    expect(logout.status).toBe(204);
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
    await expectProblem(await read(bindings), 401, "unauthenticated");
  });

  it("会員の作成 POST は最初の応答を再現し、別内容・別対象は422、別会員は独立する", async () => {
    const first = await login("one@example.com");
    const second = await login("two@example.com");
    let writes = 0;
    const handlers = memberCreate("readSelf", z.object({ quantity: z.number().int() }), async (tx, member, input) => {
      const [event] = await tx
        .insert(outbox)
        .values({ topic: "test", payload: { member: member.id, ...input } })
        .returning({ id: outbox.id });
      if (!event) throw new Error("テストの更新を保存できません");
      writes++;
      return Response.json(event, { status: 201, headers: { Location: "/receipts/" + event.id } });
    });
    const api = apiRouter().post("/receipts/:target", ...handlers);
    const key = crypto.randomUUID();
    const create = (cookie: string, quantity: number, target = "a", id: string = key) =>
      api.fetch(post("/receipts/" + target, { quantity }, { "Idempotency-Key": id, Cookie: cookie }), bindings);
    const saved = await create(first, 1);
    const replay = await create(first, 1);
    expect(replay.status).toBe(201);
    expect(replay.headers.get("Location")).toBe(saved.headers.get("Location"));
    expect(await replay.text()).toBe(await saved.text());
    await expectProblem(await create(first, 2), 422, "key_conflict");
    await expectProblem(await create(first, 1, "b"), 422, "key_conflict");
    await expectProblem(await create(first, 1, "a", ""), 400, "invalid_input");
    expect((await create(second, 1)).status).toBe(201);
    expect(writes).toBe(2);
  });
});
