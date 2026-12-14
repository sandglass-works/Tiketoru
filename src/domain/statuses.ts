export const PUBLIC_PERFORMANCE_STATUSES = ["scheduled", "on_sale", "paused", "closed"] as const;
export const PERFORMANCE_STATUSES = ["draft", ...PUBLIC_PERFORMANCE_STATUSES] as const;
export const TICKET_KINDS = ["reserved", "general"] as const;
export const ORDER_STATUSES = [
  "pending_payment",
  "confirmed",
  "refund_pending",
  "canceled",
  "expired",
  "reconciling",
  "refunded",
] as const;
export const PAYMENT_STATUSES = [
  "created",
  "requires_action",
  "processing",
  "succeeded",
  "failed",
  "canceled",
  "unknown",
] as const;
export const PAYMENT_PROVIDERS = ["mock", "stripe"] as const;
export const TICKET_STATUSES = ["valid", "used", "void"] as const;
export const HOLD_STATES = ["held", "sold", "released", "expired", "void", "unavailable", "sold_out"] as const;

export type QueueState = "before_sale" | "waiting" | "admitted" | "paused" | "sold_out" | "closed";
export type QueuePhase = "waiting" | "reserved" | "admitted" | "consumed" | "finished";

export const SCAN_RESULTS = ["accepted", "duplicate", "void", "invalid"] as const;
