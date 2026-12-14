import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Database, Transaction } from "./connection.ts";
import { idempotencyKeys } from "./schema/settlement.ts";

const storedBody = z.object({ text: z.string().nullable(), headers: z.record(z.string(), z.string()) });
export type StoredResponse = z.infer<typeof storedBody> & { status: number };

/** キーの取得・呼び出し側の更新・最初の応答を同じコミットで確定する。 */
export async function runOnce(
  db: Database,
  userId: string,
  key: string,
  requestHash: string,
  perform: (tx: Transaction) => Promise<StoredResponse>,
): Promise<StoredResponse | null> {
  return db.transaction(async (tx) => {
    const match = and(eq(idempotencyKeys.userId, userId), eq(idempotencyKeys.key, key));
    const [claimed] = await tx
      .insert(idempotencyKeys)
      .values({ userId, key, requestHash })
      .onConflictDoNothing()
      .returning({ key: idempotencyKeys.key });
    if (claimed) {
      const { status, text, headers } = await perform(tx);
      await tx.update(idempotencyKeys).set({ responseStatus: status, responseBody: { text, headers } }).where(match);
      return { status, text, headers };
    }
    const [saved] = await tx.select().from(idempotencyKeys).where(match);
    if (!saved || saved.responseStatus === null) throw new Error("確定した冪等応答を取得できません");
    if (saved.requestHash !== requestHash) return null;
    return { status: saved.responseStatus, ...storedBody.parse(saved.responseBody) };
  });
}
