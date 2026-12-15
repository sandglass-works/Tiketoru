import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect } from "vitest";
import type { Transaction } from "../../src/db/connection.ts";
import { claimRequest, finishRequest, runOnce } from "../../src/db/idempotency.ts";
import { staffRequest } from "../../src/db/staff-operations.ts";
import { audit } from "../../src/db/audit.ts";
import { registerEvent } from "../../src/db/register-catalog.ts";
import { auditLogs, outbox } from "../../src/db/schema/settlement.ts";
import { dbTest } from "./fixture.ts";
import { withPeer } from "./postgres.ts";

dbTest("同じ会員・キーへの同時要求では更新が1件になり、途中の例外後は最初からやり直せる", async ({ db }) => {
  const userId = randomUUID();
  await db.query("INSERT INTO users (id,email) VALUES ($1,$2)", [userId, "idempotency@example.com"]);
  const key = randomUUID();
  const receipt = async (tx: Transaction) => {
    const [row] = await tx
      .insert(outbox)
      .values({ topic: "receipt", payload: { userId } })
      .returning({ id: outbox.id });
    if (!row) throw new Error("応答の記録が必要です");
    return { status: 201, headers: { "content-type": "application/json" }, text: JSON.stringify(row) };
  };
  const client = drizzle(db);
  await expect(
    runOnce(client, userId, key, "first", async (tx) => {
      await receipt(tx);
      throw new Error("処理を中断");
    }),
  ).rejects.toThrow("処理を中断");
  expect((await db.query("SELECT FROM idempotency_keys WHERE user_id=$1", [userId])).rowCount).toBe(0);
  await withPeer(db, async (peer) => {
    const both = await Promise.all([client, drizzle(peer)].map((conn) => runOnce(conn, userId, key, "first", receipt)));
    expect(both[0]).toEqual(both[1]);
    expect(both[0]).toMatchObject({ status: 201 });
  });
  expect(await runOnce(client, userId, key, "changed", receipt)).toBeNull();
  expect((await db.query("SELECT FROM outbox WHERE topic='receipt'")).rowCount).toBe(1);
});

dbTest("RPC 受付後の中断を同じキーで再開し、並行した完了通知も最初の応答を返す", async ({ db }) => {
  const userId = randomUUID(),
    key = randomUUID();
  await db.query("INSERT INTO users (id,email) VALUES ($1,$2)", [userId, "replay@example.com"]);
  const connection = drizzle(db);
  expect(await claimRequest(connection, userId, key, "first")).toBe("new");
  await withPeer(db, async (peer) => {
    const other = drizzle(peer);
    expect(await claimRequest(other, userId, key, "different")).toBe("conflict");
    expect(await claimRequest(other, userId, key, "first")).toBe("pending");
    const [one, two] = await Promise.all(
      [connection, other].map((client, i) =>
        finishRequest(client, userId, key, { status: 201, text: String(i), headers: { "content-type": "text/plain" } }),
      ),
    );
    expect(one).toEqual(two);
    expect(await claimRequest(other, userId, key, "first")).toEqual(one);
  });
});

dbTest("監査の記録に失敗すると運営操作と受付も巻き戻り、同じキーでやり直せる", async ({ db }) => {
  const client = drizzle(db),
    staffId = randomUUID(),
    key = randomUUID(),
    eventId = randomUUID(),
    auditId = randomUUID();
  const record = { id: auditId, actorId: staffId, action: "registerEvent", targetId: eventId };
  await client.insert(auditLogs).values(record);
  const run = (id: string) =>
    staffRequest(client, staffId, key, "request", async (tx) => {
      await registerEvent(tx, "監査の確認", eventId);
      await audit(tx, { ...record, id });
      return { response: { status: 201, headers: {}, text: eventId } };
    });
  await expect(run(auditId)).rejects.toThrow();
  expect((await db.query("SELECT FROM events WHERE id=$1", [eventId])).rowCount).toBe(0);
  expect((await db.query("SELECT FROM staff_operation_requests WHERE staff_id=$1", [staffId])).rowCount).toBe(0);
  const success = await run(randomUUID());
  expect(await run(auditId)).toMatchObject({ response: success?.response });
  expect((await db.query("SELECT FROM events WHERE id=$1", [eventId])).rowCount).toBe(1);
});
