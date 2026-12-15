import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, primaryKey, text, unique } from "drizzle-orm/pg-core";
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
    createdAt: createdAt(),
    lookupAfter: text("lookup_after"),
    providerPaymentId: text("provider_payment_id").unique(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    status: text("status", { enum: PAYMENT_STATUSES }).notNull(),
    amountYen: integer("amount_yen").notNull(),
  },
  (t) => [
    index("payments_order").on(t.orderId),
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
    firstSubmittedAt: instant("first_submitted_at"),
    completedAt: instant("completed_at"),
  },
  (t) => [index("refunds_payment").on(t.paymentId), check("refund_amount", sql`${t.amountYen} >= 0`)],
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

const requestColumns = () => ({
  key: text("key").notNull(),
  requestHash: text("request_hash").notNull(),
  responseStatus: integer("response_status"),
  responseBody: jsonb("response_body"),
  createdAt: createdAt(),
});

export const staffOperationRequests = pgTable(
  "staff_operation_requests",
  {
    staffId: text("staff_id").notNull(),
    ...requestColumns(),
    deliveryId: text("delivery_id"),
  },
  (t) => [primaryKey({ columns: [t.staffId, t.key] })],
);

export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    userId: ref("user_id", () => users.id).notNull(),
    ...requestColumns(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.key] })],
);

export const outbox = pgTable(
  "outbox",
  {
    id: id(),
    topic: text("topic").notNull(),
    payload: jsonb("payload").notNull(),
    createdAt: createdAt(),
    sentAt: instant("sent_at"),
  },
  (t) => [
    index("outbox_unsent")
      .on(t.id)
      .where(sql`${t.sentAt} is null`),
    index("outbox_order").on(sql`(${t.payload}->>'orderId')`),
  ],
);

export const auditLogs = pgTable("audit_logs", {
  id: id(),
  actorId: text("actor_id").notNull(),
  action: text("action").notNull(),
  targetId: text("target_id").notNull(),
  reason: text("reason"),
  createdAt: createdAt(),
});
