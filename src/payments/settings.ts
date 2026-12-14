import { z } from "zod";

export interface PaymentBindings {
  MOCK_WEBHOOK_SECRET?: string;
  MOCK_PAYMENT_OPTIONS?: string;
}

export const gateLimits = z.strictObject({
  perSecond: z.int().positive().default(20),
  capacity: z.int().positive().default(5),
  concurrent: z.int().positive().default(8),
});

export const mockOptions = z.strictObject({
  outcome: z.enum(["succeeded", "failed", "processing"]).default("succeeded"),
  unavailable: z.boolean().default(false),
  loseResponse: z.boolean().default(false),
  responseDelayMs: z.int().nonnegative().default(0),
  notificationDelayMs: z.int().nonnegative().default(0),
  notificationLoss: z.number().min(0).max(1).default(0),
});
