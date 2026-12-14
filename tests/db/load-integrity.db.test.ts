import { drizzle } from "drizzle-orm/node-postgres";
import { expect } from "vitest";
import { inspectSales, salesConsistent } from "../../src/db/load-integrity.ts";
import { dbTest } from "./fixture.ts";
import { sale } from "./sale.ts";

dbTest("試験と同じ検査が valid と used の二重販売を検出し、void を数えない", async ({ db }) => {
  const target = await sale(db);
  const inspect = () => inspectSales(drizzle(db), target.performanceId);
  await db.query("BEGIN");
  try {
    // この接続の tickets だけを置き換える。永続表の部分一意制約はそのまま働く。
    await db.query("CREATE TEMP TABLE tickets (LIKE public.tickets INCLUDING DEFAULTS) ON COMMIT DROP");
    for (const status of ["valid", "used"]) {
      await db.query(
        "INSERT INTO tickets (order_item_id, performance_id, seat_id, user_id, status) VALUES ($1,$2,$3,$4,$5)",
        [await target.newItem(), target.performanceId, target.seatId, target.userId, status],
      );
    }
    const broken = await inspect();
    expect(broken).toMatchObject({ duplicateSeats: 1, issuedTickets: 2 });
    expect(salesConsistent(broken)).toBe(false);
    await db.query("UPDATE tickets SET status = 'void' WHERE status = 'valid'");
    expect(salesConsistent(await inspect())).toBe(true);
  } finally {
    await db.query("ROLLBACK");
  }
});

dbTest("自由席の実発券数と販売数の差、成功決済と期限切れ未決着を日程別に数える", async ({ db }) => {
  const target = await sale(db),
    clean = await sale(db);
  await db.query("INSERT INTO ticket_types(performance_id,kind,price_yen,sold,quota) VALUES($1,'general',1000,1,1)", [
    target.performanceId,
  ]);
  await db.query("UPDATE orders SET expires_at = now() - interval '6 minutes' WHERE id = $1", [target.orderId]);
  await db.query(
    "INSERT INTO payments(order_id,provider,idempotency_key,status,amount_yen) VALUES($1,'mock',($1::uuid)::text,'succeeded',1000)",
    [target.orderId],
  );
  const inspect = (id: string) => inspectSales(drizzle(db), id);
  expect(await inspect(target.performanceId)).toMatchObject({
    generalStockMismatch: 1,
    unsettledPayments: 1,
    overdueOrders: 1,
  });
  expect(salesConsistent(await inspect(clean.performanceId))).toBe(true);
  await expect(inspect(crypto.randomUUID())).rejects.toThrow();
});
