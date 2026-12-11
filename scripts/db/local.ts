import { Client } from "pg";

export function localHost(host = "127.0.0.1"): string {
  if (host === "::1") return host;
  if (host === "127.0.0.1" || host === "localhost") return "127.0.0.1";
  throw new Error("手元の DB 操作はループバックアドレスでだけ動かせる");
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

/** 開発・CI の専用クラスタでだけ用意する非所有者のログインロール。ロールは DB 間で共有される。 */
export async function prepareLocalRole(client: Client) {
  await client.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'tiketoru_app') THEN
      CREATE ROLE tiketoru_app LOGIN;
    END IF;
  EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
  END $$`);
}
