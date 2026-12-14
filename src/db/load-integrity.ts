import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "./connection.ts";

const count = z.int().nonnegative();
const report = z.object({
  duplicateSeats: count,
  generalStockMismatch: count,
  unsettledPayments: count,
  overdueOrders: count,
  confirmedOrders: count,
  issuedTickets: count,
  openOrders: count,
  closedUnpaid: count,
  expiredAfterCancel: count,
  paymentNotifications: count,
  pendingMail: count,
  pendingDeliveries: count,
});

/** 日程を固定し、すべての件数を同じスナップショットから数える。日程が存在しない場合も失敗。 */
export async function inspectSales(db: Database, performance: string) {
  const result = await db.execute(sql`
    WITH active AS (
      SELECT t.seat_id, i.ticket_type_id FROM tickets t JOIN order_items i ON i.id = t.order_item_id
      WHERE t.performance_id = ${performance} AND t.status <> 'void'
    ), sale AS (SELECT * FROM orders WHERE performance_id = ${performance})
    SELECT
      (SELECT count(*)::int FROM (SELECT seat_id FROM active WHERE seat_id IS NOT NULL
        GROUP BY seat_id HAVING count(*) > 1) doubled) AS "duplicateSeats",
      (SELECT count(*)::int FROM ticket_types tt LEFT JOIN (
        SELECT ticket_type_id, count(*) AS issued FROM active GROUP BY ticket_type_id
      ) a ON a.ticket_type_id = tt.id
        WHERE tt.performance_id = ${performance} AND tt.kind = 'general'
        AND (tt.sold > tt.quota OR COALESCE(a.issued, 0) <> tt.sold)) AS "generalStockMismatch",
      (SELECT count(*)::int FROM payments p JOIN sale o ON o.id = p.order_id
        WHERE p.status = 'succeeded' AND o.status NOT IN ('confirmed', 'refund_pending', 'refunded')) AS "unsettledPayments",
      (SELECT count(*)::int FROM sale WHERE status IN ('pending_payment', 'reconciling')
        AND expires_at < now() - interval '5 minutes') AS "overdueOrders",
      (SELECT count(*)::int FROM sale WHERE status = 'confirmed') AS "confirmedOrders",
      (SELECT count(*)::int FROM active) AS "issuedTickets",
      (SELECT count(*)::int FROM sale WHERE status IN ('pending_payment', 'reconciling', 'refund_pending')) AS "openOrders",
      (SELECT count(*)::int FROM sale WHERE status IN ('expired','canceled')) AS "closedUnpaid",
      (SELECT count(*)::int FROM (
        SELECT o.id FROM sale o JOIN payments p ON p.order_id = o.id
        WHERE o.status = 'expired' AND o.expires_at <= now()
        GROUP BY o.id HAVING bool_and(p.status = 'canceled')
      ) expired) AS "expiredAfterCancel",
      (SELECT count(*)::int FROM payment_events e JOIN payments p ON e.payload->>'paymentId' = p.id::text
        AND e.provider = p.provider JOIN sale o ON o.id = p.order_id) AS "paymentNotifications",
      (SELECT count(*)::int FROM outbox b JOIN sale o ON b.payload->>'orderId' = o.id::text
        WHERE b.sent_at IS NULL) AS "pendingDeliveries",
      (SELECT count(*)::int FROM outbox b JOIN sale o ON b.payload->>'orderId' = o.id::text
        WHERE b.topic = 'confirmation-email' AND b.sent_at IS NULL) AS "pendingMail"
    FROM performances WHERE id = ${performance}
  `);
  return report.parse(result.rows[0]);
}

export function salesConsistent(result: z.infer<typeof report>) {
  return (
    result.duplicateSeats === 0 &&
    result.generalStockMismatch === 0 &&
    result.unsettledPayments === 0 &&
    result.overdueOrders === 0
  );
}
