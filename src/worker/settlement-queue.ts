import { recordMetric } from "../domain/metrics.ts";
import { z } from "zod";
import type { Database } from "../db/connection.ts";
import { databaseForDelivery, deliverOperation } from "./operation-delivery.ts";
import { paymentOrder, settle } from "../db/confirm.ts";
import { notification, finishNotification } from "../db/outbox.ts";
import { observePayment, readEvent } from "../db/payment-events.ts";
import { finishRefund } from "../db/refunds.ts";
import { reconcile } from "./reconciliation.ts";
import { orderSources, paymentMessage } from "../domain/settlement.ts";
import { shopperName } from "../domain/shopping.ts";
import { ApiError, type ApiBindings } from "./api.ts";
import { mailSender } from "./mail.ts";

const outboxMessage = z.strictObject({ outboxId: z.uuid() });

export async function consumeMessage(env: ApiBindings, queue: string, body: unknown) {
  if (!env.shoppingRuntime) throw new ApiError("unavailable");
  const db = <T>(work: (database: Database) => Promise<T>) => databaseForDelivery(env, work);
  if (queue === env.SETTLEMENT_QUEUES?.outbox) {
    const { outboxId } = outboxMessage.parse(body);
    const row = await db((database) => notification(database, outboxId));
    if (!row) return;
    if (row.topic === "sale-status" || row.topic === "void-inventory") {
      await deliverOperation(env, row);
      return;
    }
    if (row.topic === "refund") {
      const provider = env.paymentService?.(row.provider);
      if (!provider || provider.name !== row.provider) throw new ApiError("unavailable");
      const { paymentId, refundId, amountYen } = row;
      let receipt = await provider.refund({ paymentId, refundId, amountYen });
      if (receipt.kind === "unknown") receipt = await provider.status(paymentId, refundId);
      if (
        receipt.kind !== "refund" ||
        receipt.paymentId !== paymentId ||
        receipt.refundId !== refundId ||
        receipt.amountYen !== amountYen
      )
        throw new Error("返金の完了と金額を確認できません");
      const { providerRefundId } = receipt;
      const { newlyCompleted, deliveryId } = await db((database) => finishRefund(database, row, providerRefundId));
      if (newlyCompleted) recordMetric(env, "refunded");
      if (deliveryId && env.OUTBOX_QUEUE) await env.OUTBOX_QUEUE.send({ outboxId: deliveryId });
      return;
    }
    if (row.topic === "tickets-issued") {
      await env.shoppingRuntime
        .shopper(shopperName(row.performanceId, row.userId))
        .ticketsIssued(row.holdId, row.id, row.createdAt.getTime());
    }
    return db((database) =>
      finishNotification(database, row, (recipient, id) => mailSender(env)(recipient, { kind: "confirmation", id })),
    );
  }
  if (queue !== env.SETTLEMENT_QUEUES?.payments) throw new Error("知らない決済キューです");
  const message = paymentMessage.parse(body);
  let id: string;
  if ("eventId" in message) {
    const { event, provider } = await db((database) => readEvent(database, message.eventId));
    await db((database) => observePayment(database, provider, event));
    if (event.status !== "succeeded") return;
    id = event.paymentId;
  } else if ("paymentId" in message) id = message.paymentId;
  else return db((database) => reconcile(database, env, message));
  const order = await db((database) => paymentOrder(database, id));
  const session = env.shoppingRuntime.shopper(shopperName(order.performanceId, order.userId));
  const committed = orderSources.confirmed.includes(order.status) && (await session.commit(order.holdId));
  const { status, pending, newlyConfirmed } = await db((database) => settle(database, id, committed));
  if (newlyConfirmed) recordMetric(env, "confirmed");
  if (status === "refund_pending" || status === "refunded") await session.closeOrder(order.holdId);
  else await session.finishOrder(order.holdId);
  if (!env.OUTBOX_QUEUE) throw new ApiError("unavailable");
  for (const row of pending) await env.OUTBOX_QUEUE.send({ outboxId: row.id });
}
