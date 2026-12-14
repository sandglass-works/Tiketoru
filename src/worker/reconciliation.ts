import type { Database } from "../db/connection.ts";
import { closeMissingSession } from "../db/stripe-checkout.ts";
import { observePayment } from "../db/payment-events.ts";
import { recordMetric } from "../domain/metrics.ts";
import { closeUnpaid, countUnresolvedOrders, PAGE_SIZE, reviewOrder, reviewPage } from "../db/reconciliation.ts";
import { scanKinds, type PaymentMessage, type ScanKind } from "../domain/settlement.ts";
import { shopperName } from "../domain/shopping.ts";
import { ApiError, type ApiBindings } from "./api.ts";
import { compareSeatInventory } from "./compare-inventory.ts";

async function scanPage(db: Database, env: ApiBindings, kind: ScanKind, after?: string) {
  const payments = env.PAYMENT_EVENTS,
    outbox = env.OUTBOX_QUEUE;
  if (!payments || !outbox) throw new ApiError("unavailable");
  const page = await reviewPage(db, kind, after);
  for (const { id } of page) {
    if (kind === "outbox") await outbox.send({ outboxId: id });
    else await payments.send(kind === "orders" ? { orderId: id } : { performanceId: id });
  }
  const last = page.at(-1);
  if (last && page.length === PAGE_SIZE) await payments.send({ scan: kind, after: last.id });
}

async function checkOrder(db: Database, env: ApiBindings, orderId: string) {
  const review = await reviewOrder(db, orderId);
  if (!review) return;
  const { order, attempts, firstExpiry } = review;
  const closing = firstExpiry || order.status === "reconciling";
  for (const attempt of attempts) {
    if (attempt.status !== "succeeded") {
      if (!closing && order.status !== "pending_payment") continue;
      const provider = env.paymentService?.(attempt.provider);
      if (!provider || provider.name !== attempt.provider) throw new ApiError("unavailable");
      const cancel = () => provider.cancel(attempt.id, attempt.amountYen);
      let result = firstExpiry ? await cancel() : await provider.status(attempt.id);
      if (
        order.status === "reconciling" &&
        ((result.kind === "payment" && !["succeeded", "failed", "canceled"].includes(result.status)) ||
          (result.kind === "rejected" && result.reason === "not_found"))
      )
        result = await cancel();
      if (closing && result.kind === "absent") {
        await closeMissingSession(db, attempt.id);
        continue;
      }
      if (result.kind !== "payment") {
        if (closing) console.warn({ event: "order_reconciliation_pending", orderId });
        continue;
      }
      await observePayment(db, provider.name, result);
      if (result.status !== "succeeded") continue;
    }
    if (!env.PAYMENT_EVENTS) throw new ApiError("unavailable");
    await env.PAYMENT_EVENTS.send({ paymentId: attempt.id });
  }
  const closed = closing ? await closeUnpaid(db, orderId) : undefined;
  // DB 更新直後に中断しても、同じ注文の再配送で入場枠を返す。
  if (closed || order.status === "expired" || order.status === "canceled") {
    if (!env.shoppingRuntime) throw new ApiError("unavailable");
    await env.shoppingRuntime.shopper(shopperName(order.performanceId, order.userId)).closeOrder(order.holdId);
  }
}

type ReviewMessage = Exclude<PaymentMessage, { paymentId: string } | { eventId: string }>;

export async function reconcile(db: Database, env: ApiBindings, message: ReviewMessage) {
  if ("orderId" in message) await checkOrder(db, env, message.orderId);
  else if ("performanceId" in message) {
    const { onlyInventory, onlyTickets, differentOwner } = await compareSeatInventory(db, message.performanceId);
    recordMetric(env, "inventory_mismatches", onlyInventory + onlyTickets + differentOwner);
  } else if ("scan" in message) await scanPage(db, env, message.scan, message.after);
  else {
    if (!env.PAYMENT_EVENTS) throw new ApiError("unavailable");
    for (const kind of scanKinds) await env.PAYMENT_EVENTS.send({ scan: kind });
    try {
      recordMetric(env, "unresolved_orders", await countUnresolvedOrders(db));
    } catch {
      // 集計専用の読み取りが失敗しても、投入済みの照合を再配送させない。
      console.error({ event: "metric_read_failed", metric: "unresolved_orders" });
    }
  }
}
