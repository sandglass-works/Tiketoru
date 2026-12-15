import { and, eq, isNull, sql } from "drizzle-orm";
import { now } from "../lib/time.ts";
import { audit } from "./audit.ts";
import { issuedPayment, requestRefund } from "./confirm.ts";
import type { Database, Transaction } from "./connection.ts";
import { completedResponse, type StoredResponse } from "./idempotency.ts";
import { changeOrder, lockOrder } from "./orders.ts";
import { performances } from "./schema/catalog.ts";
import { outbox, staffOperationRequests } from "./schema/settlement.ts";

export function staffRequest(
  db: Database,
  staffId: string,
  key: string,
  requestHash: string,
  perform: (tx: Transaction) => Promise<{ response: StoredResponse; deliveryId?: string }>,
) {
  return db.transaction(async (tx) => {
    const requests = staffOperationRequests;
    const match = and(eq(requests.staffId, staffId), eq(requests.key, key));
    const inserted = await tx
      .insert(requests)
      .values({ staffId, key, requestHash })
      .onConflictDoNothing()
      .returning({ key: requests.key });
    if (inserted.length === 0) {
      const [row] = await tx.select().from(requests).where(match);
      if (!row || row.requestHash !== requestHash) return null;
      const response = completedResponse(row);
      if (!response) throw new Error("運営操作の受付結果がありません");
      return { response, deliveryId: row.deliveryId };
    }
    const result = await perform(tx);
    const { status, ...body } = result.response;
    await tx
      .update(requests)
      .set({ responseStatus: status, responseBody: body, deliveryId: result.deliveryId })
      .where(match);
    return result;
  });
}

export async function updateSale(
  tx: Transaction,
  performanceId: string,
  status: "paused" | "on_sale",
  staffId: string,
  reason?: string,
) {
  const [performance] = await tx.select().from(performances).where(eq(performances.id, performanceId)).for("update");
  if (!performance) return "not_found";
  const time = now();
  if (
    time >= performance.saleEndsAt ||
    time < performance.saleStartsAt ||
    (status === "paused" ? !["scheduled", "on_sale"].includes(performance.status) : performance.status !== "paused")
  )
    return "sale_conflict";
  const [pending] = await tx
    .select({ id: outbox.id })
    .from(outbox)
    .where(
      and(
        eq(outbox.topic, "sale-status"),
        isNull(outbox.sentAt),
        sql`${outbox.payload}->>'performanceId' = ${performanceId}`,
      ),
    )
    .limit(1);
  if (pending) return "sale_conflict";
  const revision = performance.saleRevision + 1;
  await tx.update(performances).set({ status, saleRevision: revision }).where(eq(performances.id, performanceId));
  const deliveryId = crypto.randomUUID();
  await tx
    .insert(outbox)
    .values({ id: deliveryId, topic: "sale-status", payload: { performanceId, revision, status } });
  await audit(tx, {
    actorId: staffId,
    targetId: performanceId,
    action: status === "paused" ? "pauseSales" : "resumeSales",
    reason,
  });
  return { deliveryId };
}

export async function refundOrder(tx: Transaction, orderId: string, staffId: string, reason: string) {
  const order = await lockOrder(tx, orderId);
  if (!order) return "not_found";
  if (order.status !== "confirmed") return "order_conflict";
  const paymentId = await issuedPayment(tx, orderId);
  if (!paymentId) throw new Error("発券に使った決済がありません");
  await changeOrder(tx, orderId, "refund_pending");
  return requestRefund(tx, order, paymentId, reason, staffId);
}
