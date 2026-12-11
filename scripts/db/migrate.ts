import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Client } from "pg";

export const migrationsFolder = fileURLToPath(new URL("../../src/db/migrations", import.meta.url));

/** 1本の専用接続で、同じ DB への並行適用を直列化してから生成 SQL を流す。 */
export async function runMigrations(client: Client): Promise<void> {
  await client.query("SET lock_timeout = '5s'");
  await client.query("SET statement_timeout = '120s'");
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('tiketoru:migrate'))");
    try {
      await migrate(drizzle(client), { migrationsFolder });
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext('tiketoru:migrate'))");
    }
  } catch (error) {
    for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
      if (!("code" in cause)) continue;
      if (cause.code === "55P03")
        throw new Error("DDL のロック待ちが5秒を超えました。競合する処理の終了後に再実行してください", {
          cause: error,
        });
      if (cause.code === "57014")
        throw new Error("DDL が120秒を超えて中断されました。変更を分割してから再実行してください", { cause: error });
    }
    throw error;
  }
}
