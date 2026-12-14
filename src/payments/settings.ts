import { z } from "zod";

export interface PaymentBindings {
  PAYMENT_PROVIDER?: string;
  STRIPE_MODE?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_RETURN_ORIGIN?: string;
  MOCK_WEBHOOK_SECRET?: string;
  MOCK_PAYMENT_OPTIONS?: string;
}

export const gateLimits = z.strictObject({
  perSecond: z.int().positive().default(20),
  capacity: z.int().positive().default(5),
  concurrent: z.int().positive().default(8),
});

export const stripeGateLimits = gateLimits.extend({ capacity: z.int().positive().default(1) });

export const mockOptions = z.strictObject({
  outcome: z.enum(["succeeded", "failed", "processing"]).default("succeeded"),
  unavailable: z.boolean().default(false),
  loseResponse: z.boolean().default(false),
  responseDelayMs: z.int().nonnegative().default(0),
  notificationDelayMs: z.int().nonnegative().default(0),
  notificationLoss: z.number().min(0).max(1).default(0),
});
