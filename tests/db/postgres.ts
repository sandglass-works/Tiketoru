import { randomUUID } from "node:crypto";
import { Client } from "pg";

export function localHost(host = "127.0.0.1"): string {
  if (host === "::1") return host;
  if (host === "127.0.0.1" || host === "localhost") return "127.0.0.1";
  throw new Error("実 DB のテストはループバックアドレスでだけ動かせる");
}

// PostgreSQL の識別子はバインドできない。生成した形式だけを DDL に渡す。
export function testDatabaseName(name: string): string {
  if (!/^tiketoru_test_[a-f0-9]{32}$/.test(name)) throw new Error("テスト用の DB 名が必要");
  return name;
}

export async function withClient<T>(database: string, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({
    host: localHost(process.env["PGHOST"]),
    database,
    user: "postgres",
    connectionTimeoutMillis: 5000,
  });
  try {
    await client.connect();
    return await run(client);
  } finally {
    await client.end();
  }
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
