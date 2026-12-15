import { readMigrationFiles } from "drizzle-orm/migrator";
import { expect } from "vitest";
import { migrationsFolder, runMigrations } from "../../scripts/db/migrate.ts";
import { withPeer } from "./postgres.ts";
import { dbTest } from "./fixture.ts";

dbTest("空から移行した雛形は設計の全表を持ち、再適用しても履歴と既存行を維持する", async ({ db }) => {
  const names = [
    "users",
    "events",
    "venues",
    "venue_sections",
    "seats",
    "performances",
    "ticket_types",
    "performance_seats",
    "orders",
    "order_items",
    "payments",
    "refunds",
    "tickets",
    "gate_scans",
    "account_purchases",
    "payment_events",
    "idempotency_keys",
    "staff_operation_requests",
    "outbox",
    "audit_logs",
    "login_challenges",
    "sessions",
  ];
  const tables = await db.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename",
  );
  expect(tables.rows.map((row) => row.tablename)).toEqual(names.sort());
  const history = () => db.query("SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id");
  const applied = await history();
  const files = readMigrationFiles({ migrationsFolder });
  expect(files.length).toBeGreaterThan(0);
  expect(applied.rows).toEqual(files.map((file) => ({ hash: file.hash, created_at: String(file.folderMillis) })));
  await db.query("INSERT INTO users (email) VALUES ('test@example.com')");
  await runMigrations(db);
  expect((await history()).rows).toEqual(applied.rows);
  await expect(db.query("INSERT INTO users (email) VALUES ('Test@example.com')")).rejects.toMatchObject({
    code: "23505",
    constraint: "users_email_unique",
  });
});

dbTest("別接続が履歴表をロック中なら、適用を打ち切って再実行の案内を返す", { timeout: 15_000 }, async ({ db }) => {
  await db.query("BEGIN");
  try {
    await db.query("LOCK TABLE drizzle.__drizzle_migrations IN ACCESS EXCLUSIVE MODE");
    await withPeer(db, async (peer) => {
      await expect(runMigrations(peer)).rejects.toThrow("ロック待ちが5秒を超えました");
    });
  } finally {
    await db.query("ROLLBACK");
  }
});
