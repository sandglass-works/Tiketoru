import { SignJWT, jwtVerify } from "jose";
import { z } from "zod";
import { now } from "../lib/time.ts";
import { ApiError, type ApiBindings } from "./api.ts";

export function admissionCookie(performanceId: string) {
  return "__Host-admission-" + performanceId;
}
export const ADMISSION_SECONDS = 5 * 60;
const purpose = "shopping-admission";
const keysSchema = z
  .array(z.strictObject({ kid: z.string().min(1), secret: z.string().min(32) }))
  .min(1)
  .max(2);
const claims = z.object({ jti: z.uuid(), exp: z.int(), iat: z.int(), shard: z.int().nonnegative() });

function keys(env: ApiBindings) {
  try {
    const keys = keysSchema.parse(JSON.parse(env.ADMISSION_KEYS ?? ""));
    if (new Set(keys.map((key) => key.kid)).size === keys.length) return keys;
  } catch {
    /* 鍵の内容はログに含めない。 */
  }
  throw new ApiError("unavailable");
}

export async function issueAdmission(env: ApiBindings, member: string, performance: string, shard: number) {
  const current = keys(env)[0];
  if (!current) throw new ApiError("unavailable");
  const issued = Math.floor(now().getTime() / 1000);
  return new SignJWT({ performance, shard })
    .setProtectedHeader({ alg: "HS256", kid: current.kid, typ: purpose })
    .setAudience(purpose)
    .setSubject(member)
    .setIssuedAt(issued)
    .setExpirationTime(issued + ADMISSION_SECONDS)
    .setJti(crypto.randomUUID())
    .sign(new TextEncoder().encode(current.secret));
}

export async function readAdmission(env: ApiBindings, token: string | undefined, member: string, performance: string) {
  if (!token) throw new ApiError("not_admitted");
  const trusted = keys(env);
  try {
    const { payload } = await jwtVerify(
      token,
      (header) => {
        const key = trusted.find((entry) => entry.kid === header.kid);
        if (!key) throw new Error("未知の鍵です");
        return new TextEncoder().encode(key.secret);
      },
      {
        algorithms: ["HS256"],
        typ: purpose,
        audience: purpose,
        subject: member,
        currentDate: now(),
        maxTokenAge: ADMISSION_SECONDS,
      },
    );
    const { jti, exp, iat } = claims.parse(payload);
    if (payload["performance"] === performance && exp > iat && exp <= iat + ADMISSION_SECONDS) {
      return { jti, expiresAt: exp * 1000 };
    }
  } catch {
    /* 不正な Cookie は同じ応答にする。 */
  }
  throw new ApiError("not_admitted");
}
