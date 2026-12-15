import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";
import { and, desc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { now } from "../lib/time.ts";
import type { Database, Transaction } from "./connection.ts";
import { loginChallenges, sessions, users } from "./schema/members.ts";

export const CODE_MINUTES = 10;
const CODE_LIFETIME = CODE_MINUTES * 60_000;
export const RESEND_SECONDS = 60;
const ATTEMPTS = 5;
export const SESSION_SECONDS = 8 * 60 * 60;
const memberFields = { id: users.id, email: users.email };
export type Member = Pick<typeof users.$inferSelect, "id" | "email">;

function codeDigest(secret: string, id: string, code: string) {
  return createHmac("sha256", secret)
    .update("login-code:" + id + ":" + code)
    .digest();
}

export const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

export function matchesTokenHash(token: string, hash: string) {
  const expected = Buffer.from(hash, "hex"),
    submitted = Buffer.from(tokenHash(token), "hex");
  return expected.length === submitted.length && timingSafeEqual(expected, submitted);
}

async function latestChallenge(tx: Transaction, email: string) {
  // 新規会員ではロックする行がまだ無い。citext の比較と同じ宛先の発行・照合を順に通す。
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(lower(${email}::text), 0))`);
  const { id, codeHash, attempts, expiresAt, consumedAt } = loginChallenges;
  const [challenge] = await tx
    .select({ id, codeHash, attempts, expiresAt, consumedAt })
    .from(loginChallenges)
    .where(eq(loginChallenges.email, email))
    .orderBy(desc(loginChallenges.expiresAt))
    .limit(1);
  return challenge;
}

export async function issueCode(db: Database, email: string, secret: string) {
  return db.transaction(async (tx) => {
    const latest = await latestChallenge(tx, email);
    const issuedAt = now();
    if (latest && latest.expiresAt.getTime() - CODE_LIFETIME + RESEND_SECONDS * 1000 > issuedAt.getTime()) return null;
    // 履歴を残さず、前のコードは再発行と同時に失効させる。
    await tx.delete(loginChallenges).where(eq(loginChallenges.email, email));
    const id = randomUUID();
    const code = randomInt(1_000_000).toString().padStart(6, "0");
    await tx.insert(loginChallenges).values({
      id,
      email,
      codeHash: codeDigest(secret, id, code).toString("hex"),
      expiresAt: new Date(issuedAt.getTime() + CODE_LIFETIME),
    });
    return code;
  });
}

export async function exchangeCode(db: Database, email: string, code: string, secret: string) {
  return db.transaction(async (tx) => {
    const challenge = await latestChallenge(tx, email);
    const instant = now();
    const submitted = codeDigest(secret, challenge?.id ?? "", code);
    const expected = challenge ? Buffer.from(challenge.codeHash, "hex") : Buffer.alloc(submitted.length);
    const matches = expected.length === submitted.length && timingSafeEqual(expected, submitted);
    if (!challenge || challenge.consumedAt || challenge.attempts >= ATTEMPTS || challenge.expiresAt <= instant)
      return null;
    const [changed] = await tx
      .update(loginChallenges)
      .set(matches ? { consumedAt: instant } : { attempts: sql`${loginChallenges.attempts} + 1` })
      .where(
        and(
          eq(loginChallenges.id, challenge.id),
          isNull(loginChallenges.consumedAt),
          lt(loginChallenges.attempts, ATTEMPTS),
          gt(loginChallenges.expiresAt, instant),
        ),
      )
      .returning({ id: loginChallenges.id });
    if (!matches || !changed) return null;

    await tx.insert(users).values({ email }).onConflictDoNothing({ target: users.email });
    const [member] = await tx.select(memberFields).from(users).where(eq(users.email, email));
    if (!member) throw new Error("コード確認済みの会員を取得できません");
    const token = randomBytes(32).toString("base64url");
    await tx.insert(sessions).values({
      tokenHash: tokenHash(token),
      userId: member.id,
      createdAt: instant,
      expiresAt: new Date(instant.getTime() + SESSION_SECONDS * 1000),
    });
    return { member, token };
  });
}

export async function currentSession(db: Database, token: string) {
  const [member] = await db
    .select({ member: memberFields, expiresAt: sessions.expiresAt })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(and(eq(sessions.tokenHash, tokenHash(token)), gt(sessions.expiresAt, now())));
  return member;
}

export async function currentMember(db: Database, token: string) {
  return (await currentSession(db, token))?.member;
}

export async function revokeSession(db: Database, token: string) {
  await db.delete(sessions).where(eq(sessions.tokenHash, tokenHash(token)));
}
