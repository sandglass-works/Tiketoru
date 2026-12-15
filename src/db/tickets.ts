import { and, eq, sql } from "drizzle-orm";
import type { Scan } from "../domain/ticket-qr.ts";
import type { Database } from "./connection.ts";
import { tokenHash } from "./member-auth.ts";
import { events, performances, seats, venueSections } from "./schema/catalog.ts";
import { gateScans, orderItems, tickets } from "./schema/sales.ts";

export function ownedTickets(db: Database, memberId: string, ticketId?: string) {
  return db
    .select({
      ticketId: tickets.id,
      orderId: orderItems.orderId,
      eventName: events.name,
      startsAt: performances.startsAt,
      seatName: seats.name,
      sectionName: venueSections.name,
      performanceId: tickets.performanceId,
      seatId: tickets.seatId,
      ticketTypeId: orderItems.ticketTypeId,
      status: tickets.status,
    })
    .from(tickets)
    .innerJoin(orderItems, eq(orderItems.id, tickets.orderItemId))
    .innerJoin(performances, eq(performances.id, tickets.performanceId))
    .innerJoin(events, eq(events.id, performances.eventId))
    .leftJoin(seats, eq(seats.id, tickets.seatId))
    .leftJoin(venueSections, eq(venueSections.id, seats.sectionId))
    .where(and(eq(tickets.userId, memberId), ticketId ? eq(tickets.id, ticketId) : undefined))
    .orderBy(tickets.id);
}

export async function recordScan(
  db: Database,
  device: { deviceId: string; performanceId: string },
  scan: Scan,
  verifiedId: string | null,
) {
  const { deviceId, performanceId } = device;
  const { scanId, scannedAt, qr } = scan;
  const requestHash = tokenHash(JSON.stringify([performanceId, scannedAt, qr]));
  return db.transaction(async (tx) => {
    // 読取 ID は初回にロックできる行がない。同じ ID に異なるチケットを同時送信しても最初の受付を保つ。
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([deviceId, scanId])}::text, 0))`,
    );
    const [saved] = await tx
      .select({ hash: gateScans.requestHash, result: gateScans.result })
      .from(gateScans)
      .where(and(eq(gateScans.deviceId, deviceId), eq(gateScans.scanId, scanId)));
    if (saved) return { scanId, result: saved.hash === requestHash ? saved.result : ("conflict" as const) };

    const [ticket] = verifiedId
      ? await tx
          .select({ id: tickets.id, status: tickets.status })
          .from(tickets)
          .where(and(eq(tickets.id, verifiedId), eq(tickets.performanceId, performanceId)))
          .for("update")
      : [];
    const result = ticket
      ? ({ valid: "accepted", used: "duplicate", void: "void" } as const)[ticket.status]
      : "invalid";
    if (ticket?.status === "valid") await tx.update(tickets).set({ status: "used" }).where(eq(tickets.id, ticket.id));
    await tx
      .insert(gateScans)
      .values({ deviceId, scanId, requestHash, ticketId: ticket?.id, scannedAt: new Date(scannedAt), result });
    return { scanId, result };
  });
}
