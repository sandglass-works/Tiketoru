import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { ORDER_STATUSES, SCAN_RESULTS, TICKET_STATUSES } from "../../domain/statuses.ts";
import { performanceSeats, performances, seats, ticketTypes } from "./catalog.ts";
import { allowed, createdAt, id, instant, ref } from "./columns.ts";
import { users } from "./members.ts";

export const orders = pgTable(
  "orders",
  {
    id: id(),
    userId: ref("user_id", () => users.id).notNull(),
    performanceId: ref("performance_id", () => performances.id).notNull(),
    holdId: text("hold_id").unique().notNull(),
    status: text("status", { enum: ORDER_STATUSES }).notNull(),
    totalYen: integer("total_yen").notNull(),
    cancelRequested: boolean("cancel_requested").default(false).notNull(),
    expiresAt: instant("expires_at").notNull(),
    version: integer("version").default(1).notNull(),
  },
  (t) => [
    index("orders_awaiting_review")
      .on(t.id)
      .where(sql`${t.status} in ('pending_payment', 'reconciling')`),
    allowed("order_status", t.status, ORDER_STATUSES),
    check("order_amount", sql`${t.totalYen} >= 0`),
  ],
);

export const orderItems = pgTable(
  "order_items",
  {
    id: id(),
    orderId: ref("order_id", () => orders.id).notNull(),
    ticketTypeId: ref("ticket_type_id", () => ticketTypes.id).notNull(),
    seatId: ref("seat_id", () => seats.id),
    priceYen: integer("price_yen").notNull(),
  },
  (t) => [index("order_items_order").on(t.orderId), check("item_price", sql`${t.priceYen} >= 0`)],
);

export const tickets = pgTable(
  "tickets",
  {
    id: id(),
    orderItemId: ref("order_item_id", () => orderItems.id)
      .notNull()
      .unique(),
    performanceId: ref("performance_id", () => performances.id).notNull(),
    seatId: ref("seat_id", () => seats.id),
    userId: ref("user_id", () => users.id).notNull(),
    status: text("status", { enum: TICKET_STATUSES }).notNull(),
  },
  (t) => [
    index("tickets_owner").on(t.userId),
    allowed("ticket_status", t.status, TICKET_STATUSES),
    foreignKey({
      name: "ticket_performance_seat",
      columns: [t.performanceId, t.seatId],
      foreignColumns: [performanceSeats.performanceId, performanceSeats.seatId],
    }).onDelete("restrict"),
    uniqueIndex("tickets_active_seat")
      .on(t.performanceId, t.seatId)
      .where(sql`${t.seatId} IS NOT NULL AND ${t.status} <> 'void'`),
  ],
);

export const accountPurchases = pgTable(
  "account_purchases",
  {
    userId: ref("user_id", () => users.id).notNull(),
    performanceId: ref("performance_id", () => performances.id).notNull(),
    quantity: integer("quantity").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.performanceId] }), check("purchase_quantity", sql`${t.quantity} >= 0`)],
);

export const gateScans = pgTable(
  "gate_scans",
  {
    deviceId: text("device_id").notNull(),
    scanId: uuid("scan_id").notNull(),
    requestHash: text("request_hash").notNull(),
    ticketId: ref("ticket_id", () => tickets.id),
    scannedAt: instant("scanned_at").notNull(),
    receivedAt: createdAt(),
    result: text("result", { enum: SCAN_RESULTS }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.deviceId, t.scanId] }),
    allowed("gate_scan_result", t.result, SCAN_RESULTS),
    index("gate_scans_ticket").on(t.ticketId),
  ],
);
