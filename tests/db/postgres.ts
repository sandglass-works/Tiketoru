import type { Client } from "pg";
import { randomUUID } from "node:crypto";
import { withClient } from "../../scripts/db/local.ts";

// PostgreSQL の識別子はバインドできない。生成した形式だけを DDL に渡す。
export function testDatabaseName(name: string): string {
  if (!/^tiketoru_test_[a-f0-9]{32}$/.test(name)) throw new Error("テスト用の DB 名が必要");
  return name;
}

export async function createTestDatabase(template?: string): Promise<string> {
  const name = testDatabaseName("tiketoru_test_" + randomUUID().replaceAll("-", ""));
  const source = template === undefined ? "template0" : testDatabaseName(template);
  await withClient("postgres", (admin) => admin.query(`CREATE DATABASE ${name} TEMPLATE ${source}`));
  return name;
}

export async function dropTestDatabase(name: string): Promise<void> {
  const target = testDatabaseName(name);
  await withClient("postgres", (admin) => admin.query(`DROP DATABASE ${target}`));
}

/** 同じテスト用 DB に独立したトランザクションを張る。 */
export function withPeer<T>(client: Client, run: (peer: Client) => Promise<T>): Promise<T> {
  return withClient(testDatabaseName(client.database ?? ""), run);
}
