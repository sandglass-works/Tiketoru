import { z } from "zod";
import type { ORDER_STATUSES, PAYMENT_STATUSES } from "./statuses.ts";

export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

// 通知は順不同なので途中の段を飛ばせる。閉じた後の成功は返金のために記録する。
export const paymentSources: Record<PaymentStatus, PaymentStatus[]> = {
  created: [],
  requires_action: ["created"],
  processing: ["created", "requires_action"],
  unknown: ["created", "requires_action", "processing"],
  failed: ["created", "requires_action", "processing", "unknown"],
  canceled: ["created", "requires_action", "processing", "unknown"],
  succeeded: ["created", "requires_action", "processing", "unknown", "canceled", "failed"],
};

export const orderSources: Record<OrderStatus, OrderStatus[]> = {
  pending_payment: [],
  confirmed: ["pending_payment", "reconciling"],
  reconciling: ["pending_payment"],
  canceled: ["pending_payment", "reconciling"],
  expired: ["pending_payment", "reconciling"],
  refund_pending: ["pending_payment", "reconciling", "expired", "canceled", "confirmed"],
  refunded: ["refund_pending"],
};

export const notificationTopics = ["tickets-issued", "confirmation-email"] as const;

export const scanKinds = ["orders", "outbox", "seats"] as const;
export type ScanKind = (typeof scanKinds)[number];
export const letter = z.strictObject({
  queue: z.enum(["payments", "outbox"]),
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
});
export const outboxMessage = z.strictObject({ outboxId: z.uuid() });
export const paymentMessage = z.union([
  z.strictObject({ eventId: z.uuid() }),
  z.strictObject({ paymentId: z.uuid() }),
  z.strictObject({ operation: z.literal("reconcile") }),
  z.strictObject({ scan: z.enum(scanKinds), after: z.uuid().optional() }),
  z.strictObject({ orderId: z.uuid() }),
  z.strictObject({ performanceId: z.uuid() }),
]);
export type PaymentMessage = z.infer<typeof paymentMessage>;
