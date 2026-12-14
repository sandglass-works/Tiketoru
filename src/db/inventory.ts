import { and, eq, ne } from "drizzle-orm";
import { seatSections } from "../domain/inventory-layout.ts";
import type { Database } from "./connection.ts";
import { performanceSeats, seats } from "./schema/catalog.ts";
import { orderItems, orders, tickets } from "./schema/sales.ts";

/** 日程内の販売対象と有効・使用済みチケットを同じスナップショットから読み、区画ごとに渡す。 */
export async function readSeatInventory(db: Database, performanceId: string) {
  const active = db
    .select({ seatId: tickets.seatId, memberId: tickets.userId, holdId: orders.holdId })
    .from(tickets)
    .innerJoin(orderItems, eq(tickets.orderItemId, orderItems.id))
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .where(and(eq(tickets.performanceId, performanceId), ne(tickets.status, "void")))
    .as("active_tickets");
  const rows = await db
    .select({
      seatId: seats.id,
      sortOrder: seats.sortOrder,
      sectionId: seats.sectionId,
      memberId: active.memberId,
      holdId: active.holdId,
    })
    .from(performanceSeats)
    .innerJoin(seats, eq(seats.id, performanceSeats.seatId))
    .leftJoin(active, eq(active.seatId, seats.id))
    .where(eq(performanceSeats.performanceId, performanceId));
  const sold = new Map(
    rows.flatMap(({ seatId, memberId, holdId }) =>
      memberId !== null && holdId !== null ? [[seatId, { seatId, memberId, holdId }] as const] : [],
    ),
  );
  return seatSections(performanceId, rows).map((section) => ({
    ...section,
    sold: section.seatIds.flatMap((id) => sold.get(id) ?? []),
  }));
}
