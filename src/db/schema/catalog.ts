import { sql } from "drizzle-orm";
import { check, foreignKey, integer, pgTable, primaryKey, text, unique, uuid } from "drizzle-orm/pg-core";
import { PERFORMANCE_STATUSES, TICKET_KINDS } from "../../domain/statuses.ts";
import { allowed, id, instant, ref, sortOrder } from "./columns.ts";

const named = () => ({ id: id(), name: text("name").notNull(), sortOrder: sortOrder() });
export const events = pgTable("events", named());
export const venues = pgTable("venues", named());
export const venueSections = pgTable("venue_sections", {
  ...named(),
  venueId: ref("venue_id", () => venues.id).notNull(),
});
export const seats = pgTable("seats", { ...named(), sectionId: ref("section_id", () => venueSections.id).notNull() });

export const performances = pgTable(
  "performances",
  {
    id: id(),
    eventId: ref("event_id", () => events.id).notNull(),
    venueId: ref("venue_id", () => venues.id).notNull(),
    startsAt: instant("starts_at").notNull(),
    saleStartsAt: instant("sale_starts_at").notNull(),
    saleEndsAt: instant("sale_ends_at").notNull(),
    status: text("status", { enum: PERFORMANCE_STATUSES }).notNull(),
    saleRevision: integer("sale_revision").default(0).notNull(),
    perAccountLimit: integer("per_account_limit").notNull(),
    admissionPerSecond: integer("admission_per_second").notNull(),
    maxActiveShoppers: integer("max_active_shoppers").notNull(),
  },
  (t) => [
    allowed("performance_status", t.status, PERFORMANCE_STATUSES),
    check(
      "performance_limits",
      sql`${t.perAccountLimit} > 0 AND ${t.admissionPerSecond} > 0 AND ${t.maxActiveShoppers} > 0`,
    ),
  ],
);

export const ticketTypes = pgTable(
  "ticket_types",
  {
    id: id(),
    performanceId: ref("performance_id", () => performances.id).notNull(),
    kind: text("kind", { enum: TICKET_KINDS }).notNull(),
    priceYen: integer("price_yen").notNull(),
    quota: integer("quota"),
    sold: integer("sold"),
  },
  (t) => [
    unique("ticket_type_in_performance").on(t.performanceId, t.id),
    allowed("ticket_kind", t.kind, TICKET_KINDS),
    check("ticket_price", sql`${t.priceYen} >= 0`),
    check(
      "ticket_stock",
      sql`(${t.kind} = 'reserved' AND ${t.quota} IS NULL AND ${t.sold} IS NULL)
    OR (${t.kind} = 'general' AND ${t.quota} IS NOT NULL AND ${t.sold} IS NOT NULL AND ${t.sold} BETWEEN 0 AND ${t.quota})`,
    ),
  ],
);

export const performanceSeats = pgTable(
  "performance_seats",
  {
    performanceId: uuid("performance_id").notNull(),
    seatId: ref("seat_id", () => seats.id).notNull(),
    ticketTypeId: uuid("ticket_type_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.performanceId, t.seatId] }),
    foreignKey({
      name: "performance_seat_ticket_type",
      columns: [t.performanceId, t.ticketTypeId],
      foreignColumns: [ticketTypes.performanceId, ticketTypes.id],
    }).onDelete("restrict"),
  ],
);
