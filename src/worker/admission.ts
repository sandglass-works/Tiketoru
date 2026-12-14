import { errors, SignJWT, jwtVerify } from "jose";
import { z } from "zod";
import { ADMISSION_SECONDS, type Rank } from "../domain/queue.ts";
import { now } from "../lib/time.ts";
import { ApiError, type ApiBindings } from "./api.ts";

export function admissionCookie(performanceId: string) {
  return "__Host-admission-" + performanceId;
}
export const ticketCookie = (performance: string) => "__Host-queue-" + performance;
const ticketPurpose = "queue-ticket";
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

export function signingKid(env: ApiBindings) {
  const current = keys(env)[0];
  if (!current) throw new ApiError("unavailable");
  return current.kid;
}

function sign(
  env: ApiBindings,
  kind: string,
  member: string,
  issued: number,
  expires: number,
  id: string,
  data: Record<string, unknown>,
  kid?: string,
) {
  const trusted = keys(env);
  const current = kid ? trusted.find((key) => key.kid === kid) : trusted[0];
  if (!current) throw new ApiError("unavailable");
  return new SignJWT(data)
    .setProtectedHeader({ alg: "HS256", kid: current.kid, typ: kind })
    .setAudience(kind)
    .setSubject(member)
    .setIssuedAt(issued)
    .setExpirationTime(expires)
    .setJti(id)
    .sign(new TextEncoder().encode(current.secret));
}
async function verify(env: ApiBindings, token: string | undefined, kind: string) {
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
      { algorithms: ["HS256"], typ: kind, audience: kind, currentDate: now() },
    );
    return payload;
  } catch (error) {
    // 署名・用途の検証を通った期限切れの整理券には販売終了だけを案内する。
    if (kind === ticketPurpose && error instanceof errors.JWTExpired && error.claim === "exp") return error.payload;
    throw new ApiError("not_admitted");
  }
}

export function issueAdmission(
  env: ApiBindings,
  member: string,
  performance: string,
  shard: number,
  grant: { joined?: number; issued: number; jti: string; kid: string },
) {
  return sign(
    env,
    purpose,
    member,
    grant.issued,
    grant.issued + ADMISSION_SECONDS,
    grant.jti,
    { performance, shard, joined: grant.joined },
    grant.kid,
  );
}

const admissionClaims = claims.extend({ joined: z.int().nonnegative().optional() });

export async function readAdmission(env: ApiBindings, token: string | undefined, member: string, performance: string) {
  const payload = await verify(env, token, purpose);
  const parsed = admissionClaims.safeParse(payload);
  if (!parsed.success || payload.sub !== member || payload["performance"] !== performance)
    throw new ApiError("not_admitted");
  const { jti, exp, iat, shard } = parsed.data;
  if (exp <= iat || exp > iat + ADMISSION_SECONDS || iat > Math.floor(now().getTime() / 1000))
    throw new ApiError("not_admitted");
  return { jti, expiresAt: exp * 1000, shard, performance, member, joined: parsed.data.joined };
}

type Ticket = Rank & { joined: number; performance: string; shard: number; ends: number };
export function signTicket(env: ApiBindings, member: string, session: string, sessionEnds: number, entry: Ticket) {
  const { score, joined, performance, shard, ends, ticket } = entry;
  return sign(env, ticketPurpose, member, Math.floor(joined / 1000), Math.floor(ends / 1000), ticket, {
    performance,
    shard,
    score,
    session,
    sessionEnds,
  });
}

const ticketClaims = claims.extend({
  sub: z.uuid(),
  score: z.number().nonnegative(),
  session: z.string(),
  sessionEnds: z.int(),
  performance: z.uuid(),
});
export async function readTicket(env: ApiBindings, token: string | undefined, session: string, performance: string) {
  const result = ticketClaims.safeParse(await verify(env, token, ticketPurpose));
  if (
    !result.success ||
    result.data.session !== session ||
    result.data.performance !== performance ||
    result.data.sessionEnds <= now().getTime()
  )
    throw new ApiError("not_admitted");
  return result.data;
}
