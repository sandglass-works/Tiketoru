import { and, eq, exists, inArray } from "drizzle-orm";
import type { Database } from "./connection.ts";
import { events, performances, ticketTypes, venues } from "./schema/catalog.ts";
import { PUBLIC_PERFORMANCE_STATUSES } from "../domain/statuses.ts";

const published = inArray(performances.status, PUBLIC_PERFORMANCE_STATUSES);
const eventFields = { id: events.id, name: events.name };
const schedule = {
  id: performances.id,
  startsAt: performances.startsAt,
  saleStartsAt: performances.saleStartsAt,
  saleEndsAt: performances.saleEndsAt,
  status: performances.status,
};

export function listEvents(db: Database) {
  return db
    .select(eventFields)
    .from(events)
    .where(
      exists(
        db
          .select({ id: performances.id })
          .from(performances)
          .where(and(eq(performances.eventId, events.id), published)),
      ),
    )
    .orderBy(events.sortOrder, events.id);
}

export async function readEvent(db: Database, id: string) {
  const rows = await db
    .select({ event: eventFields, performance: schedule })
    .from(events)
    .innerJoin(performances, eq(performances.eventId, events.id))
    .where(and(eq(events.id, id), published))
    .orderBy(performances.startsAt, performances.id);
  const first = rows[0];
  return first && { ...first.event, performances: rows.map((row) => row.performance) };
}

export async function readPerformance(db: Database, id: string) {
  const rows = await db
    .select({
      performance: { ...schedule, eventId: performances.eventId, perAccountLimit: performances.perAccountLimit },
      venue: { id: venues.id, name: venues.name },
      ticketType: { id: ticketTypes.id, kind: ticketTypes.kind, priceYen: ticketTypes.priceYen },
    })
    .from(performances)
    .innerJoin(venues, eq(venues.id, performances.venueId))
    .leftJoin(ticketTypes, eq(ticketTypes.performanceId, performances.id))
    .where(and(eq(performances.id, id), published))
    .orderBy(ticketTypes.priceYen, ticketTypes.id);
  const first = rows[0];
  return (
    first && { ...first.performance, venue: first.venue, ticketTypes: rows.flatMap((row) => row.ticketType ?? []) }
  );
}

export async function queueSettings(db: Database, id: string) {
  const [row] = await db
    .select({ ...schedule, rate: performances.admissionPerSecond, maximum: performances.maxActiveShoppers })
    .from(performances)
    .where(and(eq(performances.id, id), published));
  if (!row || row.status === "draft") return null;
  return {
    performance: id,
    status: row.status,
    starts: row.saleStartsAt.getTime(),
    ends: row.saleEndsAt.getTime(),
    rate: row.rate,
    maximum: row.maximum,
  };
}
