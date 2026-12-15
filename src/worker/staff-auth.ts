import type { MiddlewareHandler } from "hono";
import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import { z } from "zod";
import { matchesTokenHash } from "../db/member-auth.ts";
import { can, staffPermissions } from "../domain/permissions.ts";
import { ApiError, type ApiBindings, type ApiEnv } from "./api.ts";
import { secretValue } from "./ticket-keys.ts";

const grants = z.record(z.uuid(), z.array(z.enum(staffPermissions)));
const localCredential = z.strictObject({ staffId: z.uuid(), hash: z.string().regex(/^[a-f0-9]{64}$/) });
let signingKeys: { issuer: string; keys: ReturnType<typeof createRemoteJWKSet> } | undefined;

async function accessStaff(env: ApiBindings, jwt?: string) {
  if (!jwt) throw new ApiError("unauthenticated");
  const issuer = env.STAFF_ACCESS_ISSUER,
    audience = env.STAFF_ACCESS_AUDIENCE;
  if (!issuer || !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer) || !audience)
    throw new ApiError("unavailable");
  if (signingKeys?.issuer !== issuer)
    signingKeys = { issuer, keys: createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer)) };
  try {
    const { payload } = await jwtVerify(jwt, signingKeys.keys, {
      issuer,
      audience,
      algorithms: ["RS256"],
      requiredClaims: ["sub", "exp", "type"],
    });
    const sub = z.uuid().safeParse(payload.sub);
    if (payload["type"] !== "app" || !sub.success) throw new ApiError("unauthenticated");
    return sub.data;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (
      error instanceof errors.JOSEError &&
      !(error instanceof errors.JWKSTimeout) &&
      !(error instanceof errors.JWKSInvalid)
    )
      throw new ApiError("unauthenticated");
    throw new ApiError("unavailable");
  }
}

export function requireStaff(permission: (typeof staffPermissions)[number]): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    let staffId: string;
    if (c.env.STAFF_AUTH_MODE === "local") {
      const credential = secretValue(c.env.STAFF_LOCAL_AUTH, localCredential);
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(c.req.header("Authorization") ?? "")?.[1];
      if (!token || !matchesTokenHash(token, credential.hash)) throw new ApiError("unauthenticated");
      staffId = credential.staffId;
    } else {
      if (c.env.STAFF_AUTH_MODE !== "access") throw new ApiError("unavailable");
      staffId = await accessStaff(c.env, c.req.header("Cf-Access-Jwt-Assertion"));
    }
    const allowed = secretValue(c.env.STAFF_GRANTS, grants)[staffId] ?? [];
    if (!can({ role: "staff", allowed }, permission)) throw new ApiError("forbidden");
    c.set("staffId", staffId);
    return next();
  };
}
