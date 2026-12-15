import { queue } from "./queue.ts";
import { deleteCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { exchangeCode, issueCode, revokeSession, SESSION_SECONDS } from "../db/member-auth.ts";
import { ApiError, apiRouter, database, jsonInput, type ApiBindings } from "./api.ts";
import { COOKIE_ATTRIBUTES, requireMember, SESSION_COOKIE } from "./member.ts";
import { ticketApi } from "./tickets.ts";
import { orderApi } from "./orders.ts";
import { shopping } from "./shopping.ts";
import { staffApi } from "./staff.ts";
import { catalog } from "./catalog.ts";
import { mailSender } from "./mail.ts";
import { verifyTurnstile } from "./turnstile.ts";

const email = z.string().trim().max(254).toLowerCase().pipe(z.email());
const requestCode = z.strictObject({ email, turnstileToken: z.string().min(1).max(2048) });
const login = z.strictObject({ email, code: z.string().regex(/^\d{6}$/) });

function otpSecret(env: ApiBindings) {
  if (!env.LOGIN_CODE_SECRET || env.LOGIN_CODE_SECRET.length < 32) throw new ApiError("unavailable");
  return env.LOGIN_CODE_SECRET;
}

const app = apiRouter()
  .use("/auth/*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    return next();
  })
  .route("/staff", staffApi)
  .route("/", catalog)
  .route("/", shopping)
  .route("/", queue)
  .route("/", orderApi)
  .route("/", ticketApi)
  .get("/auth/challenge", (c) => {
    // 空の action は公式テスト設定を選んだ環境のみ。
    const local = c.env.TURNSTILE_ACTION === "" && c.env.QUEUE_TURNSTILE_ACTION === "";
    if (!local && !c.env.TURNSTILE_SITE_KEY) throw new ApiError("unavailable");
    return c.json({
      local,
      siteKey: c.env.TURNSTILE_SITE_KEY ?? "",
      login: c.env.TURNSTILE_ACTION,
      queue: c.env.QUEUE_TURNSTILE_ACTION ?? "queue",
    });
  })
  .get("/health", (c) => c.json({ ok: true }))
  .post("/auth/login-codes", jsonInput(requestCode), async (c) => {
    const { email, turnstileToken } = c.req.valid("json");
    const send = mailSender(c.env);
    const secret = otpSecret(c.env);
    await verifyTurnstile(c.env, turnstileToken);
    const code = await database(c, (db) => issueCode(db, email, secret));
    if (code !== null) await send(email, { kind: "login-code", code });
    return c.body(null, 202);
  })
  .post("/auth/sessions", jsonInput(login), async (c) => {
    const { email, code } = c.req.valid("json");
    const send = mailSender(c.env);
    const secret = otpSecret(c.env);
    const session = await database(c, (db) => exchangeCode(db, email, code, secret));
    if (!session) throw new ApiError("invalid_code");
    setCookie(c, SESSION_COOKIE, session.token, { ...COOKIE_ATTRIBUTES, maxAge: SESSION_SECONDS });
    try {
      await send(session.member.email, { kind: "login-notice" });
    } catch {
      // コードは消費済み。通知の失敗でログインをやり直させない。
      console.error({ event: "login_notice_failed" });
    }
    return c.body(null, 204);
  })
  .delete("/auth/sessions/current", requireMember("endSession"), async (c) => {
    await database(c, (db) => revokeSession(db, c.get("sessionToken")));
    deleteCookie(c, SESSION_COOKIE, COOKIE_ATTRIBUTES);
    return c.body(null, 204);
  })
  .get("/me", requireMember("readSelf"), (c) => c.json(c.get("member")));

/** 画面から API の型だけを読むための型（src/web は src/worker を `import type` でだけ読める）。 */
export type AppType = typeof app;

/** @public Workers ランタイムがリクエストを渡す入口。 */
export default app;
