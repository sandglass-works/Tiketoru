import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { currentSession } from "../db/member-auth.ts";
import { can, type Permission } from "../domain/permissions.ts";
import { ApiError, database, type ApiEnv } from "./api.ts";

export const SESSION_COOKIE = "__Host-session";
export const COOKIE_ATTRIBUTES = { path: "/", secure: true, httpOnly: true, sameSite: "Lax" } as const;

export function requireMember(permission: Permission): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    const token = getCookie(c, SESSION_COOKIE);
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new ApiError("unauthenticated");
    const session = await database(c, (db) => currentSession(db, token));
    if (!session) throw new ApiError("unauthenticated");
    const { member } = session;
    if (!can({ role: "member" }, permission)) throw new ApiError("forbidden");
    await memberLimit(c, member.id);
    c.set("sessionExpires", session.expiresAt.getTime());
    c.set("member", member);
    c.set("sessionToken", token);
    return next();
  };
}

export async function memberLimit(c: Context<ApiEnv>, id: string) {
  if (!c.env.MEMBER_LIMIT) throw new ApiError("unavailable");
  if (!(await c.env.MEMBER_LIMIT.limit({ key: id })).success) throw new ApiError("rate_limited");
}
