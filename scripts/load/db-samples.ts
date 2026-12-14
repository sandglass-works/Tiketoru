import type { Client } from "pg";
import { setTimeout as sleep } from "node:timers/promises";

/** 専用 DB のアプリ接続を k6 の実行中だけ標本化する。観測用の接続は含めない。 */
export async function sampleDatabase(client: Client, signal: AbortSignal) {
  let samples = 0,
    peakConnections = 0,
    peakLockWaits = 0;
  while (!signal.aborted) {
    const {
      rows: [row],
    } = await client.query<{ connections: number; locks: number }>(`
      SELECT count(*)::int AS connections, count(*) FILTER (WHERE wait_event_type = 'Lock')::int AS locks
      FROM pg_stat_activity WHERE datname = current_database() AND usename = 'tiketoru_app'
    `);
    if (!row) throw new Error("DB の接続数を取得できません");
    samples++;
    peakConnections = Math.max(peakConnections, row.connections);
    peakLockWaits = Math.max(peakLockWaits, row.locks);
    await sleep(250);
  }
  return { samples, peakConnections, peakLockWaits };
}
