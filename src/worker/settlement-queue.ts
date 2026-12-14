import { z } from "zod";
import { withDatabase, type Database } from "../db/connection.ts";
import { paymentOrder, settle } from "../db/confirm.ts";
import { notification, finishNotification } from "../db/outbox.ts";
import { observePayment, readEvent } from "../db/payment-events.ts";
import { orderSources } from "../domain/settlement.ts";
import { shopperName } from "../domain/shopping.ts";
import { ApiError, type ApiBindings } from "./api.ts";
import { mailSender } from "./mail.ts";

const paymentMessage = z.union([z.strictObject({ eventId: z.uuid() }), z.strictObject({ paymentId: z.uuid() })]);
const outboxMessage = z.strictObject({ outboxId: z.uuid() });

export async function consumeMessage(env: ApiBindings, queue: string, body: unknown) {
  const connection = env.HYPERDRIVE?.connectionString;
  if (!connection || !env.shoppingRuntime) throw new ApiError("unavailable");
  const db = <T>(work: (database: Database) => Promise<T>) => withDatabase(connection, work);
  if (queue === env.SETTLEMENT_QUEUES?.outbox) {
    const { outboxId } = outboxMessage.parse(body);
    const row = await db((database) => notification(database, outboxId));
    if (!row) return;
    if (row.topic === "tickets-issued") {
      await env.shoppingRuntime.shopper(shopperName(row.performanceId, row.userId)).ticketsIssued(row.holdId, row.id);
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
  } else id = message.paymentId;
  const order = await db((database) => paymentOrder(database, id));
  const session = env.shoppingRuntime.shopper(shopperName(order.performanceId, order.userId));
  const committed = orderSources.confirmed.includes(order.status) && (await session.commit(order.holdId));
  const { status, pending } = await db((database) => settle(database, id, committed));
  if (status === "refund_pending") await session.closeOrder(order.holdId);
  else await session.finishOrder(order.holdId);
  if (!env.OUTBOX_QUEUE) throw new ApiError("unavailable");
  for (const row of pending) await env.OUTBOX_QUEUE.send({ outboxId: row.id });
}
