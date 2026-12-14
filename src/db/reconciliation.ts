import { and, eq, gt, inArray, isNull, lt, lte, or } from "drizzle-orm";
import type { ScanKind } from "../domain/settlement.ts";
import { now } from "../lib/time.ts";
import type { Database } from "./connection.ts";
import { activeAttempts, changeOrder, lockOrder } from "./orders.ts";
import { performanceSeats } from "./schema/catalog.ts";
import { orders } from "./schema/sales.ts";
import { outbox } from "./schema/settlement.ts";

export const PAGE_SIZE = 25;
const nearDeadline = () => new Date(now().getTime() + 120_000);

/** 期限を5分超過しても決着していない注文を、照合の起動ごとに数える。 */
export function countUnresolvedOrders(db: Database) {
  const cutoff = new Date(now().getTime() - 5 * 60_000);
  return db.$count(
    orders,
    and(inArray(orders.status, ["pending_payment", "reconciling"]), lt(orders.expiresAt, cutoff)),
  );
}

export function reviewPage(db: Database, kind: ScanKind, after?: string) {
  if (kind === "outbox")
    return db
      .select({ id: outbox.id })
      .from(outbox)
      .where(and(isNull(outbox.sentAt), after ? gt(outbox.id, after) : undefined))
      .orderBy(outbox.id)
      .limit(PAGE_SIZE);
  if (kind === "seats") {
    const id = performanceSeats.performanceId;
    return db
      .selectDistinct({ id })
      .from(performanceSeats)
      .where(after ? gt(id, after) : undefined)
      .orderBy(id)
      .limit(PAGE_SIZE);
  }
  return db
    .select({ id: orders.id })
    .from(orders)
    .where(
      and(
        or(
          eq(orders.status, "reconciling"),
          and(eq(orders.status, "pending_payment"), lte(orders.expiresAt, nearDeadline())),
        ),
        after ? gt(orders.id, after) : undefined,
      ),
    )
    .orderBy(orders.id)
    .limit(PAGE_SIZE);
}

/** 遅れて届いた Queue メッセージは現在の状態から再開する。期限後は決済試行の追加を止める。 */
export function reviewOrder(db: Database, id: string) {
  return db.transaction(async (tx) => {
    const order = await lockOrder(tx, id);
    if (!order || (order.status === "pending_payment" && order.expiresAt > nearDeadline())) return null;
    const firstExpiry = order.status === "pending_payment" && order.expiresAt <= now();
    if (firstExpiry) await changeOrder(tx, id, "reconciling");
    const attempts = await activeAttempts(tx, id);
    return { order, attempts, firstExpiry };
  });
}

export function closeUnpaid(db: Database, id: string) {
  return db.transaction(async (tx) => {
    const order = await lockOrder(tx, id);
    if (order?.status !== "reconciling" || (await activeAttempts(tx, id)).length) return;
    return changeOrder(tx, id, order.cancelRequested ? "canceled" : "expired");
  });
}
