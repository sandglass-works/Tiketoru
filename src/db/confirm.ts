import { and, eq, isNull, sql } from "drizzle-orm";
import { notificationTopics, orderSources } from "../domain/settlement.ts";
import type { Database, Transaction } from "./connection.ts";
import { changeOrder } from "./orders.ts";
import { performances, ticketTypes } from "./schema/catalog.ts";
import { orders, orderItems, tickets, accountPurchases } from "./schema/sales.ts";
import { audit } from "./audit.ts";
import { outbox, payments, refunds } from "./schema/settlement.ts";

type Order = typeof orders.$inferSelect;
class AllocationConflict extends Error {}

async function issueTickets(tx: Transaction, order: Order, paymentId: string) {
  const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, order.id));
  const [date] = await tx.select().from(performances).where(eq(performances.id, order.performanceId));
  if (!date || !items.length) throw new Error("確定に必要な日程と購入明細がありません");
  const qty = items.length;
  if (qty > date.perAccountLimit) throw new AllocationConflict("会員の購入上限を超えました");
  const [purchase] = await tx
    .insert(accountPurchases)
    .values({ userId: order.userId, performanceId: order.performanceId, quantity: qty })
    .onConflictDoUpdate({
      target: [accountPurchases.userId, accountPurchases.performanceId],
      set: { quantity: sql`${accountPurchases.quantity} + ${qty}` },
      setWhere: sql`${accountPurchases.quantity} + ${qty} <= ${date.perAccountLimit}`,
    })
    .returning();
  if (!purchase) throw new AllocationConflict("会員の購入上限を超えました");
  const general = new Map<string, number>();
  for (const item of items)
    if (item.seatId === null) general.set(item.ticketTypeId, (general.get(item.ticketTypeId) ?? 0) + 1);
  for (const [id, quantity] of general) {
    const sold = sql`${ticketTypes.sold} + ${quantity}`;
    const [updated] = await tx
      .update(ticketTypes)
      .set({ sold })
      .where(and(eq(ticketTypes.id, id), sql`${sold} <= ${ticketTypes.quota}`))
      .returning();
    if (!updated) throw new AllocationConflict("自由席の販売上限を超えました");
  }
  const issued = await tx
    .insert(tickets)
    .values(
      items.map((item) => ({
        orderItemId: item.id,
        userId: order.userId,
        seatId: item.seatId,
        performanceId: order.performanceId,
        status: "valid" as const,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: tickets.id });
  if (issued.length !== qty) throw new AllocationConflict("販売済みの席が含まれています");
  await tx
    .insert(outbox)
    .values(notificationTopics.map((topic) => ({ topic, payload: { orderId: order.id, paymentId } })));
}

export async function requestRefund(
  tx: Transaction,
  order: Order,
  paymentId: string,
  reason: string,
  actorId = "payment-events",
) {
  const refundId = crypto.randomUUID(),
    deliveryId = crypto.randomUUID();
  await tx.insert(refunds).values({ id: refundId, paymentId, amountYen: order.totalYen });
  await tx
    .insert(outbox)
    .values({ id: deliveryId, topic: "refund", payload: { orderId: order.id, paymentId, refundId } });
  await audit(tx, { actorId, action: "refund_requested", targetId: order.id, reason });
  return { refundId, deliveryId };
}

export async function issuedPayment(tx: Transaction, id: string) {
  const [issued] = await tx
    .select({ paymentId: sql<string>`${outbox.payload}->>'paymentId'` })
    .from(outbox)
    .where(and(eq(outbox.topic, "tickets-issued"), sql`${outbox.payload}->>'orderId' = ${id}`));
  return issued?.paymentId;
}

export async function paymentOrder(db: Database | Transaction, paymentId: string, lock = false) {
  const query = db
    .select({ order: orders })
    .from(payments)
    .innerJoin(orders, eq(orders.id, payments.orderId))
    .where(and(eq(payments.id, paymentId), eq(payments.status, "succeeded"), eq(payments.amountYen, orders.totalYen)));
  const [result] = await (lock ? query.for("update", { of: orders }) : query);
  if (!result) throw new Error("成功した決済と金額の一致する注文が必要です");
  return result.order;
}

export async function settle(db: Database, paymentId: string, committed: boolean) {
  return db.transaction(async (tx) => {
    const order = await paymentOrder(tx, paymentId, true);
    const id = order.id;
    let status = order.status;
    if (["confirmed", "refunded", "refund_pending"].includes(order.status)) {
      // 別の試行が後から成功しても、同じ注文を再発券しない。追加で受領した代金だけを返す。
      const issued = await issuedPayment(tx, id);
      if (issued !== paymentId) {
        const returned = await tx
          .select({ paymentId: refunds.paymentId })
          .from(payments)
          .innerJoin(refunds, eq(refunds.paymentId, payments.id))
          .where(eq(payments.orderId, id));
        // 以前の発券・返金の決済を特定できた場合だけ、別の入金として扱う。
        if ((issued || returned.length > 0) && !returned.some((row) => row.paymentId === paymentId))
          await requestRefund(tx, order, paymentId, "決着済みの注文に別の決済成功が届きました");
      }
    } else {
      if (committed && orderSources.confirmed.includes(order.status)) {
        try {
          // 制約違反だけをセーブポイントまで戻す。通信障害・デッドロックは Queue に返す。
          await tx.transaction(async (savepoint) => {
            await changeOrder(savepoint, id, "confirmed");
            await issueTickets(savepoint, order, paymentId);
          });
          status = "confirmed";
        } catch (error) {
          if (!(error instanceof AllocationConflict)) throw error;
          await changeOrder(tx, id, "refund_pending");
          await requestRefund(tx, order, paymentId, error.message);
          status = "refund_pending";
        }
      } else {
        await changeOrder(tx, id, "refund_pending");
        await requestRefund(tx, order, paymentId, "仮押さえを確定できません");
        status = "refund_pending";
      }
    }
    // 確定の直後・Queue 投入の前に落ちた場合も、再配送で同じ行を送る。
    const pending = await tx
      .select({ id: outbox.id })
      .from(outbox)
      .where(and(isNull(outbox.sentAt), sql`${outbox.payload}->>'orderId' = ${id}`));
    return { status, pending, newlyConfirmed: status === "confirmed" && order.status !== "confirmed" };
  });
}
