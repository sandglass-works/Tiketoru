import { and, eq, inArray } from "drizzle-orm";
import { paymentSources } from "../domain/settlement.ts";
import { notificationSchema, type PaymentNotification } from "../payments/provider.ts";
import type { Database } from "./connection.ts";
import { activeAttempts, changeOrder, lockOrder } from "./orders.ts";
import { payments, paymentEvents } from "./schema/settlement.ts";

type ProviderName = typeof payments.$inferSelect.provider;
type Observation = Omit<PaymentNotification, "providerEventId">;

export async function recordEvent(db: Database, provider: ProviderName, event: PaymentNotification) {
  const [inserted] = await db
    .insert(paymentEvents)
    .values({ provider, providerEventId: event.providerEventId, payload: event })
    .onConflictDoNothing()
    .returning({ id: paymentEvents.id });
  if (inserted) return inserted.id;
  const [existing] = await db
    .select({ id: paymentEvents.id })
    .from(paymentEvents)
    .where(and(eq(paymentEvents.provider, provider), eq(paymentEvents.providerEventId, event.providerEventId)));
  if (!existing) throw new Error("記録した決済通知が必要です");
  return existing.id;
}

export async function readEvent(db: Database, id: string) {
  const [row] = await db.select().from(paymentEvents).where(eq(paymentEvents.id, id));
  if (!row) throw new Error("配送された決済通知がありません");
  return { provider: row.provider, event: notificationSchema.parse(row.payload) };
}

export async function observePayment(db: Database, provider: ProviderName, result: Observation, cancel = false) {
  return db.transaction(async (tx) => {
    const [attempt] = await tx.select().from(payments).where(eq(payments.id, result.paymentId));
    if (!attempt) throw new Error("通知に対応する決済試行がありません");
    const order = await lockOrder(tx, attempt.orderId);
    const [current] = await tx.select().from(payments).where(eq(payments.id, result.paymentId)).for("update");
    if (
      !order ||
      !current ||
      current.provider !== provider ||
      current.amountYen !== result.amountYen ||
      order.totalYen !== result.amountYen ||
      (current.providerPaymentId !== null && current.providerPaymentId !== result.providerPaymentId)
    )
      throw new Error("決済試行と通知が一致しません");
    const sources = paymentSources[result.status];
    await tx
      .update(payments)
      .set({ status: result.status, providerPaymentId: result.providerPaymentId })
      .where(and(eq(payments.id, current.id), inArray(payments.status, [result.status, ...sources])));
    if (
      cancel &&
      (result.status === "failed" || result.status === "canceled") &&
      !(await activeAttempts(tx, order.id)).length
    )
      await changeOrder(tx, order.id, "canceled");
    return order;
  });
}

export async function markUncertain(db: Database, id: string) {
  await db
    .update(payments)
    .set({ status: "unknown" })
    .where(and(eq(payments.id, id), inArray(payments.status, paymentSources.unknown)));
}
