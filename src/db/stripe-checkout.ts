import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { StripeRecords } from "../payments/stripe.ts";
import { withDatabase, type Database } from "./connection.ts";
import { orders } from "./schema/sales.ts";
import { payments, refunds } from "./schema/settlement.ts";

export function stripeRecords(connection: string): StripeRecords {
  const use = <T>(run: (db: Database) => Promise<T>) => withDatabase(connection, run);
  return {
    attempt: (paymentId) =>
      use(async (db) => {
        const [attempt] = await db
          .select({
            orderId: orders.id,
            expiresAt: orders.expiresAt,
            amountYen: payments.amountYen,
            createdAt: payments.createdAt,
            lookupAfter: payments.lookupAfter,
            providerPaymentId: payments.providerPaymentId,
          })
          .from(payments)
          .innerJoin(orders, eq(orders.id, payments.orderId))
          .where(and(eq(payments.id, paymentId), eq(payments.provider, "stripe")));
        if (!attempt) throw new Error("Stripe の決済試行がありません");
        return attempt;
      }),
    remember: (paymentId, sessionId) => use((db) => rememberSession(db, paymentId, sessionId)),
    advance: (paymentId, previous, next) =>
      use(async (db) => {
        await db
          .update(payments)
          .set({ lookupAfter: next })
          .where(
            and(
              eq(payments.id, paymentId),
              isNull(payments.providerPaymentId),
              previous === null ? isNull(payments.lookupAfter) : eq(payments.lookupAfter, previous),
            ),
          );
      }),
    startRefund: (paymentId, refundId) =>
      use(async (db) => {
        const [row] = await db
          .update(refunds)
          .set({ firstSubmittedAt: sql`coalesce(${refunds.firstSubmittedAt}, now())` })
          .where(and(eq(refunds.paymentId, paymentId), eq(refunds.id, refundId)))
          .returning({ first: refunds.firstSubmittedAt });
        if (!row?.first) throw new Error("Stripe の返金依頼がありません");
        return row.first;
      }),
  };
}

/** 通知が先着していても同じ Session だけを結びつけ、作成応答では入金状態を変更しない。 */
async function rememberSession(db: Database, id: string, session: string) {
  const [saved] = await db
    .update(payments)
    .set({ providerPaymentId: session, lookupAfter: null })
    .where(
      and(
        eq(payments.id, id),
        eq(payments.provider, "stripe"),
        or(isNull(payments.providerPaymentId), eq(payments.providerPaymentId, session)),
      ),
    )
    .returning({ id: payments.id });
  if (!saved) throw new Error("Stripe の決済試行に別の Session が記録されています");
}

export async function closeMissingSession(db: Database, paymentId: string) {
  await db
    .update(payments)
    .set({ status: "canceled", lookupAfter: null })
    .where(
      and(
        eq(payments.id, paymentId),
        eq(payments.provider, "stripe"),
        isNull(payments.providerPaymentId),
        inArray(payments.status, ["created", "unknown"]),
      ),
    );
}
