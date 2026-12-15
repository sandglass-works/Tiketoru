import { and, count, eq, exists, inArray, or } from "drizzle-orm";
import type { Database } from "./connection.ts";
import { performanceSeats, seats, ticketTypes, venueSections } from "./schema/catalog.ts";
import { accountPurchases, orderItems, orders, tickets } from "./schema/sales.ts";
import { inventoryName } from "../domain/inventory.ts";
import { seatSections } from "../domain/inventory-layout.ts";

export async function purchaseCount(db: Database, performanceId: string, memberId: string, limit: number) {
  // 注文確定と枚数の更新は同時にコミットされる。同じスナップショットで二重計上を除く。
  const rows = await db
    .select({ quantity: accountPurchases.quantity, holdId: orders.holdId })
    .from(accountPurchases)
    .leftJoin(
      orders,
      and(
        eq(orders.performanceId, accountPurchases.performanceId),
        eq(orders.userId, accountPurchases.userId),
        or(
          eq(orders.status, "confirmed"),
          and(
            eq(orders.status, "refund_pending"),
            exists(
              db
                .select({ id: tickets.id })
                .from(tickets)
                .innerJoin(orderItems, eq(orderItems.id, tickets.orderItemId))
                .where(eq(orderItems.orderId, orders.id)),
            ),
          ),
        ),
      ),
    )
    .where(and(eq(accountPurchases.performanceId, performanceId), eq(accountPurchases.userId, memberId)));
  return { quantity: rows[0]?.quantity ?? 0, confirmedIds: rows.flatMap((r) => r.holdId ?? []), limit };
}

export function generalTypes(db: Database, performanceId: string) {
  return db
    .select({ ticketTypeId: ticketTypes.id, quota: ticketTypes.quota, priceYen: ticketTypes.priceYen })
    .from(ticketTypes)
    .where(and(eq(ticketTypes.performanceId, performanceId), eq(ticketTypes.kind, "general")))
    .orderBy(ticketTypes.id);
}

export function sectionSizes(db: Database, performanceId: string) {
  // 日程の座席を区画単位に集計してから、区画ごとに表示名と並び順を取得する。
  const sizes = db
    .select({ sectionId: seats.sectionId, size: count().as("size") })
    .from(performanceSeats)
    .innerJoin(seats, eq(seats.id, performanceSeats.seatId))
    .where(eq(performanceSeats.performanceId, performanceId))
    .groupBy(seats.sectionId)
    .as("sizes");
  return db
    .select({
      sectionId: sizes.sectionId,
      name: venueSections.name,
      sortOrder: venueSections.sortOrder,
      size: sizes.size,
    })
    .from(sizes)
    .innerJoin(venueSections, eq(venueSections.id, sizes.sectionId))
    .orderBy(venueSections.sortOrder, sizes.sectionId);
}

export async function seatBlocks(
  db: Database,
  performanceId: string,
  filter: { sectionId: string } | { selection: string[] },
) {
  const sectionFilter =
    "sectionId" in filter
      ? eq(seats.sectionId, filter.sectionId)
      : inArray(
          seats.sectionId,
          db.select({ id: seats.sectionId }).from(seats).where(inArray(seats.id, filter.selection)),
        );
  const rows = await db
    .select({
      seatId: seats.id,
      name: seats.name,
      sectionId: seats.sectionId,
      sortOrder: seats.sortOrder,
      ticketTypeId: performanceSeats.ticketTypeId,
      priceYen: ticketTypes.priceYen,
    })
    .from(performanceSeats)
    .innerJoin(seats, eq(seats.id, performanceSeats.seatId))
    .innerJoin(ticketTypes, eq(ticketTypes.id, performanceSeats.ticketTypeId))
    .where(and(eq(performanceSeats.performanceId, performanceId), sectionFilter, eq(ticketTypes.kind, "reserved")))
    .orderBy(seats.sortOrder, seats.id);
  const blocks = seatSections(performanceId, rows).map((part) => ({
    name: inventoryName(performanceId, part.sectionId, part.part),
    seatIds: part.seatIds,
  }));
  if ("sectionId" in filter)
    return {
      initial: blocks,
      blocks,
      items: [],
      seats: rows.map(({ seatId, name, priceYen }) => ({ seatId, name, priceYen })),
    };
  const wanted = new Set(filter.selection);
  const items = rows
    .filter((r) => wanted.has(r.seatId))
    .map(({ seatId, ticketTypeId, priceYen }) => ({ seatId, ticketTypeId, priceYen }));
  const selected = blocks
    .map((b) => ({ name: b.name, seatIds: b.seatIds.filter((id) => wanted.has(id)) }))
    .filter((b) => b.seatIds.length);
  const names = new Set(selected.map((b) => b.name));
  return { initial: blocks.filter((b) => names.has(b.name)), blocks: selected, items, seats: [] };
}
