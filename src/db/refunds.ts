import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import { z } from "zod";
import { now } from "../lib/time.ts";
import type { Database } from "./connection.ts";
import { changeOrder, lockOrder } from "./orders.ts";
import { orderItems, orders, tickets } from "./schema/sales.ts";
import { outbox, payments, refunds } from "./schema/settlement.ts";

export async function refundDelivery(db: Database, id: string, payload: unknown) {
  const { refundId, paymentId, orderId } = z
    .strictObject({ refundId: z.uuid(), paymentId: z.uuid(), orderId: z.uuid() })
    .parse(payload);
  const [row] = await db
    .select({ amountYen: refunds.amountYen, provider: payments.provider })
    .from(refunds)
    .innerJoin(payments, eq(payments.id, refunds.paymentId))
    .innerJoin(orders, eq(orders.id, payments.orderId))
    .where(
      and(
        eq(refunds.id, refundId),
        eq(payments.id, paymentId),
        eq(orders.id, orderId),
        eq(payments.status, "succeeded"),
        eq(refunds.amountYen, payments.amountYen),
        eq(payments.amountYen, orders.totalYen),
      ),
    );
  if (!row) throw new Error("注文・決済試行・全額の返金依頼が一致しません");
  return { topic: "refund" as const, id, orderId, paymentId, refundId, ...row };
}

type Refund = Awaited<ReturnType<typeof refundDelivery>>;

export async function finishRefund(db: Database, row: Refund, providerRefundId: string) {
  return db.transaction(async (tx) => {
    const order = await lockOrder(tx, row.orderId);
    if (!order) throw new Error("返金する注文がありません");
    const completedAt = now();
    const completed = await tx
      .update(refunds)
      .set({ providerRefundId, completedAt })
      .where(and(eq(refunds.id, row.refundId), isNull(refunds.completedAt)));
    await tx
      .update(outbox)
      .set({ sentAt: completedAt })
      .where(and(eq(outbox.id, row.id), isNull(outbox.sentAt)));
    const newlyCompleted = completed.rowCount === 1;
    if (order.status !== "refund_pending") return newlyCompleted;
    const [pending] = await tx
      .select({ id: refunds.id })
      .from(refunds)
      .innerJoin(payments, eq(payments.id, refunds.paymentId))
      .where(and(eq(payments.orderId, row.orderId), isNull(refunds.completedAt)))
      .limit(1);
    if (pending) return newlyCompleted;
    // 注文全体の返金と同じコミットで入場を無効にする。読取の受付履歴は端末への再応答に残す。
    const items = tx.select({ id: orderItems.id }).from(orderItems).where(eq(orderItems.orderId, row.orderId));
    await tx
      .update(tickets)
      .set({ status: "void" })
      .where(and(inArray(tickets.orderItemId, items), ne(tickets.status, "void")));
    await changeOrder(tx, row.orderId, "refunded");
    return newlyCompleted;
  });
}
