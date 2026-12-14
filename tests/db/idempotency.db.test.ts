import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect } from "vitest";
import type { Transaction } from "../../src/db/connection.ts";
import { runOnce } from "../../src/db/idempotency.ts";
import { outbox } from "../../src/db/schema/settlement.ts";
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
