import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { MAX_SECTION_SEATS } from "../domain/inventory-layout.ts";
import type { TICKET_KINDS } from "../domain/statuses.ts";
import { now } from "../lib/time.ts";
import type { Transaction } from "./connection.ts";
import { events, performances, ticketTypes, venues, venueSections } from "./schema/catalog.ts";

export async function registerEvent(tx: Transaction, name: string, id: string = randomUUID()) {
  const [event] = await tx
    .insert(events)
    .values({ name, id })
    .onConflictDoNothing({ target: events.id })
    .returning({ id: events.id });
  return event?.id;
}

type PerformanceInput = {
  venue: string;
  startsAt: Date;
  saleStartsAt: Date;
  saleEndsAt: Date;
  perAccountLimit: number;
  admissionPerSecond: number;
  maxActiveShoppers: number;
  ticketTypes: { kind: (typeof TICKET_KINDS)[number]; priceYen: number; capacity: number }[];
};

async function insertSeats(
  tx: Transaction,
  venueId: string,
  performanceId: string,
  ticketTypeId: string,
  capacity: number,
  offset: number,
) {
  const sections = Array.from({ length: Math.ceil(capacity / MAX_SECTION_SEATS) }, (_, i) => ({
    venueId,
    sortOrder: offset + i,
    name: `第${offset + i + 1}区画`,
  }));
  await tx.insert(venueSections).values(sections);
  await tx.execute(sql`
    WITH inserted AS (
      INSERT INTO seats (section_id, name, sort_order)
      SELECT s.id, '指定席 ' || n, n
      FROM generate_series(1, ${capacity}::int) AS n
      JOIN venue_sections AS s ON s.venue_id = ${venueId} AND s.sort_order = ${offset}::int + (n - 1) / ${MAX_SECTION_SEATS}::int
      RETURNING id
    )
    INSERT INTO performance_seats (performance_id, seat_id, ticket_type_id)
    SELECT ${performanceId}, id, ${ticketTypeId} FROM inserted
  `);
  return sections.length;
}

export async function registerPerformance(tx: Transaction, eventId: string, input: PerformanceInput) {
  const { venue, ticketTypes: types, ...schedule } = input;
  const venueId = randomUUID(),
    performanceId = randomUUID();
  await tx.insert(venues).values({ id: venueId, name: venue });
  await tx.insert(performances).values({
    ...schedule,
    id: performanceId,
    eventId,
    venueId,
    status: input.saleStartsAt > now() ? "scheduled" : "on_sale",
  });
  const ticketTypeIds: string[] = [];
  let offset = 0;
  for (const { kind, priceYen, capacity } of types) {
    const id = randomUUID();
    ticketTypeIds.push(id);
    await tx
      .insert(ticketTypes)
      .values({ id, performanceId, kind, priceYen, ...(kind === "general" ? { quota: capacity, sold: 0 } : {}) });
    if (kind === "reserved") offset += await insertSeats(tx, venueId, performanceId, id, capacity, offset);
  }
  return { performanceId, ticketTypeIds };
}
