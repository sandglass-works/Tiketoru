import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Database, Transaction } from "./connection.ts";
import { idempotencyKeys } from "./schema/settlement.ts";

const storedBody = z.object({ text: z.string().nullable(), headers: z.record(z.string(), z.string()) });
export type StoredResponse = z.infer<typeof storedBody> & { status: number };
const matchKey = (userId: string, key: string) => and(eq(idempotencyKeys.userId, userId), eq(idempotencyKeys.key, key));

/** RPC は受付をコミットしてから送る。未完了の同一要求は同じキーで DO の結果を取り直せる。 */
export async function claimRequest(db: Database | Transaction, userId: string, key: string, requestHash: string) {
  const [claimed] = await db
    .insert(idempotencyKeys)
    .values({ userId, key, requestHash })
    .onConflictDoNothing()
    .returning({ key: idempotencyKeys.key });
  if (claimed) return "new";
  const [row] = await db.select().from(idempotencyKeys).where(matchKey(userId, key));
  if (!row) throw new Error("受付済みのキーを取得できません");
  if (row.requestHash !== requestHash) return "conflict";
  if (row.responseStatus === null) return "pending";
  return { status: row.responseStatus, ...storedBody.parse(row.responseBody) };
}

export async function finishRequest(db: Database | Transaction, userId: string, key: string, response: StoredResponse) {
  const match = matchKey(userId, key);
  const { status, ...body } = response;
  const [saved] = await db
    .update(idempotencyKeys)
    .set({ responseStatus: status, responseBody: body })
    .where(and(match, isNull(idempotencyKeys.responseStatus)))
    .returning({ key: idempotencyKeys.key });
  if (saved) return response;
  const [row] = await db.select().from(idempotencyKeys).where(match);
  if (!row || row.responseStatus === null) throw new Error("最初の応答を取得できません");
  return { status: row.responseStatus, ...storedBody.parse(row.responseBody) };
}

/** DB 内だけの更新は受付・更新・応答を同じコミットで確定する。 */
export async function runOnce(
  db: Database,
  userId: string,
  key: string,
  requestHash: string,
  perform: (tx: Transaction) => Promise<StoredResponse>,
): Promise<StoredResponse | null> {
  return db.transaction(async (tx) => {
    const claimed = await claimRequest(tx, userId, key, requestHash);
    if (claimed === "conflict") return null;
    if (typeof claimed !== "string") return claimed;
    return finishRequest(tx, userId, key, await perform(tx));
  });
}
