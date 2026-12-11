import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Socket } from "node:net";
import { Client } from "pg";

export type Database = NodePgDatabase;
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** 接続のプールは Hyperdrive が持つ。Worker の要求間では接続を共有しない。 */
export async function withDatabase<T>(connectionString: string, run: (db: Database) => Promise<T>): Promise<T> {
  // Workers の node:net は Hyperdrive に接続できる。終了時の読み取りも Socket が片づける。
  const client = new Client({ connectionString, connectionTimeoutMillis: 5000, stream: () => new Socket() });
  try {
    await client.connect();
    return await run(drizzle(client));
  } finally {
    await client.end();
  }
}
