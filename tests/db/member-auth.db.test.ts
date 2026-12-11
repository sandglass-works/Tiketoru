import { randomBytes, randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect } from "vitest";
import { currentMember, exchangeCode, issueCode, revokeSession } from "../../src/db/member-auth.ts";
import { dbTest } from "./fixture.ts";
import { withPeer } from "./postgres.ts";

const secret = randomBytes(32).toString("base64url");
function issued(code: string | null) {
  if (code === null) throw new Error("テストで新しいコードが必要です");
  return code;
}

dbTest("同じ宛先への同時発行と同時照合は各1回だけ通り、保存するのはハッシュだけ", async ({ db }) => {
  const email = "race@example.com";
  await withPeer(db, async (peer) => {
    const clients = [drizzle(db), drizzle(peer)];
    const codes = await Promise.all(
      clients.map((client, i) => issueCode(client, i === 0 ? email : email.toUpperCase(), secret)),
    );
    const valid = codes.filter((code) => code !== null);
    expect(valid).toHaveLength(1);
    const code = issued(valid[0] ?? null);
    const replies = await Promise.all(clients.map((client) => exchangeCode(client, email, code, secret)));
    const successful = replies.filter((result) => result !== null);
    expect(successful).toHaveLength(1);
    const session = successful[0];
    if (!session) throw new Error("テストで有効なセッションが必要です");
    const saved = await db.query<{ code_hash: string; token_hash: string; duration: number }>(
      `SELECT c.code_hash,s.token_hash,extract(epoch FROM s.expires_at - s.created_at)::int AS duration
         FROM login_challenges c JOIN users u ON u.email=c.email JOIN sessions s ON u.id=s.user_id WHERE c.email=$1`,
      [email],
    );
    expect(saved.rows).toHaveLength(1);
    expect(saved.rows[0]?.code_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(saved.rows[0]?.token_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(saved.rows[0]?.duration).toBe(28800);
    const client = drizzle(db);
    expect(await currentMember(client, session.token)).toEqual(session.member);
    await db.query("UPDATE sessions SET expires_at=now() WHERE user_id=$1", [session.member.id]);
    expect(await currentMember(client, session.token)).toBeUndefined();
    await revokeSession(client, session.token);
    expect((await db.query("SELECT FROM sessions WHERE user_id=$1", [session.member.id])).rowCount).toBe(0);
  });
});

dbTest("誤入力は5回で止まり、有効期限の境界・再発行・使用済みを区別しない", async ({ db }) => {
  const email = "attempts@example.com";
  const client = drizzle(db);
  const code = issued(await issueCode(client, email, secret));
  const wrong = code === "000000" ? "000001" : "000000";
  await withPeer(db, async (peer) => {
    const attempt = (connection: typeof client) => exchangeCode(connection, email, wrong, secret);
    for (let i = 0; i < 3; i++)
      expect(await Promise.all([attempt(client), attempt(drizzle(peer))])).toEqual([null, null]);
  });
  expect(
    (await db.query<{ attempts: number }>("SELECT attempts FROM login_challenges WHERE email=$1", [email])).rows,
  ).toEqual([{ attempts: 5 }]);
  expect(await exchangeCode(client, email, code, secret)).toBeNull();
  expect(await issueCode(client, email, secret)).toBeNull();
  await db.query("UPDATE login_challenges SET expires_at=now(),attempts=0 WHERE email=$1", [email]);
  expect(await exchangeCode(client, email, code, secret)).toBeNull();
  expect(await exchangeCode(client, "unknown@example.com", code, secret)).toBeNull();
  expect((await db.query("SELECT FROM users WHERE email=$1", [email])).rowCount).toBe(0);
  const renewed = issued(await issueCode(client, email, secret));
  expect(await exchangeCode(client, email, renewed, secret)).toBeTruthy();
  expect(await exchangeCode(client, email, renewed, secret)).toBeNull();
  expect(await currentMember(client, randomUUID())).toBeUndefined();
});
