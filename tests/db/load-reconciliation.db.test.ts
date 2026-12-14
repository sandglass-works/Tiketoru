import { drizzle } from "drizzle-orm/node-postgres";
import type { Client } from "pg";
import { afterEach, expect, vi } from "vitest";
import { verifyRun } from "../../scripts/load/verify.ts";
import * as clock from "../../src/lib/time.ts";
import { dbTest } from "./fixture.ts";
import { sale } from "./sale.ts";

afterEach(() => vi.restoreAllMocks());

const stock = { onlyInventory: 0, onlyTickets: 0, differentOwner: 0, deadLetter: false, retriedOutbox: false };

function verify(client: Client, target: Awaited<ReturnType<typeof sale>>, scenario: "s6-loss" | "s8-payment") {
  const paid = scenario === "s6-loss";
  return verifyRun(
    drizzle(client),
    scenario,
    "http://127.0.0.1",
    target.performanceId,
    1,
    [target.userId],
    {
      counts: { admitted: 0, limited: 0, lost: 0, ordered: paid ? 1 : 0, unavailable: paid ? 0 : 1 },
      receipts: new Map(paid ? [[target.orderId, { buyer: 0, seat: target.seatId }]] : []),
      statuses: {},
      latency: {},
    },
    AbortSignal.timeout(10_000),
  );
}

dbTest(
  "通知欠落では延長後の注文期限まで照合を待ち、通知を受けて発券した回を落とす",
  async ({ db }) => {
    const target = await sale(db);
    const start = clock.now();
    const later = (minutes: number) => new Date(start.getTime() + minutes * 60_000);
    await db.query("UPDATE orders SET expires_at = $2 WHERE id = $1", [target.orderId, later(20)]);
    const paymentId = crypto.randomUUID();
    await db.query(
      "INSERT INTO payments(id,order_id,provider,idempotency_key,status,amount_yen) VALUES ($1::uuid,$2,'mock',($1::uuid)::text,'created',1000)",
      [paymentId, target.orderId],
    );
    vi.spyOn(clock, "now").mockReturnValueOnce(start).mockReturnValue(later(18));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
      if (new URL(String(url)).pathname === "/api/load/reconcile") {
        expect(options?.method).toBe("POST");
        await db.query("UPDATE payments SET status = 'succeeded' WHERE id = $1", [paymentId]);
        await db.query("UPDATE orders SET status = 'confirmed' WHERE id = $1", [target.orderId]);
        await db.query(
          "INSERT INTO tickets(order_item_id,performance_id,seat_id,user_id,status) VALUES ($1,$2,$3,$4,'valid')",
          [await target.newItem(), target.performanceId, target.seatId, target.userId],
        );
        return new Response(null, { status: 204 });
      }
      return Response.json({ ...stock, available: 0 });
    });
    const run = () => verify(db, target, "s6-loss");
    expect(await run()).toMatchObject({ ok: true, sale: { paymentNotifications: 0, issuedTickets: 1 } });
    await db.query("INSERT INTO payment_events(provider,provider_event_id,payload) VALUES ('mock',$1,$2)", [
      crypto.randomUUID(),
      JSON.stringify({ paymentId }),
    ]);
    expect(await run()).toMatchObject({ ok: false, sale: { paymentNotifications: 1 } });
  },
  10_000,
);

dbTest("決済停止では全席が戻っても、注文の失効と決済試行の取り消しが揃うまで合格しない", async ({ db }) => {
  const target = await sale(db);
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ ...stock, available: 1 }));
  const run = () => verify(db, target, "s8-payment");
  await db.query("UPDATE orders SET status = 'expired' WHERE id = $1", [target.orderId]);
  await db.query(
    "INSERT INTO payments(order_id,provider,idempotency_key,status,amount_yen) VALUES ($1,'mock',$2,'created',1000)",
    [target.orderId, crypto.randomUUID()],
  );
  expect(await run()).toMatchObject({ ok: false, sale: { expiredAfterCancel: 0 } });
  await db.query("UPDATE payments SET status = 'canceled' WHERE order_id = $1", [target.orderId]);
  expect(await run()).toMatchObject({ ok: true, sale: { expiredAfterCancel: 1 } });
  await db.query("UPDATE orders SET status = 'canceled' WHERE id = $1", [target.orderId]);
  expect(await run()).toMatchObject({ ok: false, sale: { expiredAfterCancel: 0 } });
});
