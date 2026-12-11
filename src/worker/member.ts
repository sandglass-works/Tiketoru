import type { MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { currentMember } from "../db/member-auth.ts";
import { can, type Permission } from "../domain/permissions.ts";
import { ApiError, database, type ApiEnv } from "./api.ts";

export const SESSION_COOKIE = "__Host-session";
export const COOKIE_ATTRIBUTES = { path: "/", secure: true, httpOnly: true, sameSite: "Lax" } as const;

export function requireMember(permission: Permission): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    const token = getCookie(c, SESSION_COOKIE);
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new ApiError("unauthenticated");
    const member = await database(c, (db) => currentMember(db, token));
    if (!member) throw new ApiError("unauthenticated");
    if (!can({ role: "member" }, permission)) throw new ApiError("forbidden");
    if (!c.env.MEMBER_LIMIT) throw new ApiError("unavailable");
    const { success } = await c.env.MEMBER_LIMIT.limit({ key: member.id });
    if (!success) throw new ApiError("rate_limited");
    c.set("member", member);
    c.set("sessionToken", token);
    return next();
  };
}
