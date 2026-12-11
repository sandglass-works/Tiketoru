import { sql } from "drizzle-orm";
import { check, integer, jsonb, pgTable, primaryKey, text, unique } from "drizzle-orm/pg-core";
import { PAYMENT_PROVIDERS, PAYMENT_STATUSES } from "../../domain/statuses.ts";
import { allowed, createdAt, id, instant, ref } from "./columns.ts";
import { users } from "./members.ts";
import { orders } from "./sales.ts";

const provider = () => text("provider", { enum: PAYMENT_PROVIDERS }).notNull();
export const payments = pgTable(
  "payments",
  {
    id: id(),
    orderId: ref("order_id", () => orders.id).notNull(),
    provider: provider(),
    providerPaymentId: text("provider_payment_id").unique(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    status: text("status", { enum: PAYMENT_STATUSES }).notNull(),
    amountYen: integer("amount_yen").notNull(),
  },
  (t) => [
    allowed("payment_provider", t.provider, PAYMENT_PROVIDERS),
    allowed("payment_status", t.status, PAYMENT_STATUSES),
    check("payment_amount", sql`${t.amountYen} >= 0`),
  ],
);

export const refunds = pgTable(
  "refunds",
  {
    id: id(),
    paymentId: ref("payment_id", () => payments.id).notNull(),
    amountYen: integer("amount_yen").notNull(),
    providerRefundId: text("provider_refund_id").unique(),
    createdAt: createdAt(),
    completedAt: instant("completed_at"),
  },
  (t) => [check("refund_amount", sql`${t.amountYen} >= 0`)],
);

export const paymentEvents = pgTable(
  "payment_events",
  {
    id: id(),
    provider: provider(),
    providerEventId: text("provider_event_id").notNull(),
    payload: jsonb("payload").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    allowed("event_provider", t.provider, PAYMENT_PROVIDERS),
    unique("provider_event").on(t.provider, t.providerEventId),
  ],
);

export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    userId: ref("user_id", () => users.id).notNull(),
    key: text("key").notNull(),
    requestHash: text("request_hash").notNull(),
    responseStatus: integer("response_status"),
    responseBody: jsonb("response_body"),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.key] })],
);

export const outbox = pgTable("outbox", {
  id: id(),
  topic: text("topic").notNull(),
  payload: jsonb("payload").notNull(),
  createdAt: createdAt(),
  sentAt: instant("sent_at"),
});

export const auditLogs = pgTable("audit_logs", {
  id: id(),
  actorId: text("actor_id").notNull(),
  action: text("action").notNull(),
  targetId: text("target_id").notNull(),
  reason: text("reason"),
  createdAt: createdAt(),
});
