import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Held } from "../domain/shopping.ts";
import { orderSources, type OrderStatus } from "../domain/settlement.ts";
import { now } from "../lib/time.ts";
import type { Database, Transaction } from "./connection.ts";
import type { PaymentService } from "../payments/provider.ts";
import { completedResponse, type StoredResponse } from "./idempotency.ts";
import { orders, orderItems } from "./schema/sales.ts";
import { payments, idempotencyKeys } from "./schema/settlement.ts";

type Order = typeof orders.$inferSelect;
type Attempt = typeof payments.$inferSelect;
type Db = Database | Transaction;

export async function changeOrder(tx: Transaction, id: string, status: OrderStatus) {
  const [changed] = await tx
    .update(orders)
    .set({ status, version: sql`${orders.version} + 1` })
    .where(and(eq(orders.id, id), inArray(orders.status, orderSources[status])))
    .returning();
  return changed;
}

export async function ownedOrder(db: Db, memberId: string, by: { id: string } | { holdId: string }) {
  const match = "id" in by ? eq(orders.id, by.id) : eq(orders.holdId, by.holdId);
  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.userId, memberId), match));
  return order;
}

export async function lockOrder(tx: Transaction, id: string) {
  const [order] = await tx.select().from(orders).where(eq(orders.id, id)).for("update");
  return order;
}

export function activeAttempts(tx: Db, id: string) {
  return tx
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.orderId, id),
        inArray(payments.status, ["created", "processing", "requires_action", "unknown", "succeeded"]),
      ),
    );
}

export async function canRetryPayment(db: Db, order: Order) {
  return (
    order.status === "pending_payment" && order.expiresAt > now() && (await activeAttempts(db, order.id)).length === 0
  );
}

// 同じ作成 POST が途中で止まった場合に備え、確保した試行を受付行に一緒に保存する。
const refusal = z.enum(["not_found", "order_conflict"]);
const savedAttempt = z.union([z.object({ paymentId: z.uuid() }), z.object({ denied: refusal })]);
export async function preparePayment(
  db: Database,
  userId: string,
  key: string,
  provider: PaymentService["name"],
  target: { performanceId: string; held: Held } | { orderId: string; retry: boolean },
): Promise<{ order: Order; payment: Attempt } | { saved: StoredResponse } | "not_found" | "order_conflict"> {
  return db.transaction(async (tx) => {
    const match = and(eq(idempotencyKeys.userId, userId), eq(idempotencyKeys.key, key));
    const [request] = await tx.select().from(idempotencyKeys).where(match).for("update");
    if (!request) throw new Error("決済要求の受付記録が必要です");
    const saved = completedResponse(request);
    if (saved) return { saved };
    if (request.responseBody !== null) {
      const progress = savedAttempt.parse(request.responseBody);
      if ("denied" in progress) return progress.denied;
      const { paymentId } = progress;
      const [payment] = await tx.select().from(payments).where(eq(payments.id, paymentId));
      if (!payment) throw new Error("受付済みの決済試行が必要です");
      const order = await ownedOrder(tx, userId, { id: payment.orderId });
      if (!order) return "not_found";
      return { order, payment };
    }

    async function deny(denied: z.infer<typeof refusal>) {
      await tx.update(idempotencyKeys).set({ responseBody: { denied } }).where(match);
      return denied;
    }

    let order: Order | undefined;
    if ("held" in target) {
      const { held, performanceId } = target;
      if (Date.parse(held.expiresAt) <= now().getTime()) return deny("order_conflict");
      [order] = await tx
        .insert(orders)
        .values({
          userId,
          performanceId,
          holdId: held.holdId,
          status: "pending_payment",
          expiresAt: new Date(held.expiresAt),
          totalYen: held.totalYen,
        })
        .onConflictDoNothing({ target: orders.holdId })
        .returning();
      if (!order) return deny("order_conflict");
      const orderId = order.id;
      await tx.insert(orderItems).values(held.items.map((item) => ({ ...item, orderId })));
    } else {
      order = await lockOrder(tx, target.orderId);
      if (!order || order.userId !== userId) return deny("not_found");
      if (!target.retry || !(await canRetryPayment(tx, order))) return deny("order_conflict");
    }
    const paymentId = crypto.randomUUID();
    const [payment] = await tx
      .insert(payments)
      .values({
        id: paymentId,
        orderId: order.id,
        provider,
        idempotencyKey: paymentId,
        status: "created",
        amountYen: order.totalYen,
      })
      .returning();
    if (!payment) throw new Error("決済試行を保存できません");
    await tx.update(idempotencyKeys).set({ responseBody: { paymentId } }).where(match);
    return { order, payment };
  });
}

export async function beginCancel(db: Database, id: string, member: string) {
  return db.transaction(async (tx) => {
    const order = await lockOrder(tx, id);
    if (!order || order.userId !== member) return null;
    if (order.status !== "pending_payment" && order.status !== "reconciling") return { order };
    // 作成と取りやめが並んでも、新しい決済試行を開始させない。
    await changeOrder(tx, id, "reconciling");
    if (!order.cancelRequested) await tx.update(orders).set({ cancelRequested: true }).where(eq(orders.id, id));
    const [attempt] = await activeAttempts(tx, id);
    if (!attempt) await changeOrder(tx, id, "canceled");
    return { order: { ...order, status: attempt ? ("reconciling" as const) : ("canceled" as const) }, attempt };
  });
}
