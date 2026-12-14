import { DurableObject } from "cloudflare:workers";
import { now } from "../lib/time.ts";
import { gateLimits, stripeGateLimits } from "../payments/settings.ts";

interface Bucket {
  tokens: number;
  updatedAt: number;
  leases: Record<string, number>;
}

export class ProviderGate extends DurableObject<{ PAYMENT_LIMITS: string; STRIPE_LIMITS?: string }> {
  private readonly limits =
    this.ctx.id.name === "stripe"
      ? stripeGateLimits.parse(JSON.parse(this.env.STRIPE_LIMITS ?? "{}"))
      : gateLimits.parse(JSON.parse(this.env.PAYMENT_LIMITS));
  acquire(expiresAt: number): string | null {
    const time = now().getTime();
    if (expiresAt <= time) return null;
    const limits = this.limits;
    const kv = this.ctx.storage.kv;
    const previous = kv.get<Bucket>("bucket") ?? { tokens: limits.capacity, updatedAt: time, leases: {} };
    const tokens = Math.min(
      limits.capacity,
      previous.tokens + (Math.max(0, time - previous.updatedAt) * limits.perSecond) / 1000,
    );
    const active = Object.entries(previous.leases).filter(([, until]) => until > time);
    if (tokens < 1 || active.length >= limits.concurrent) return null;
    const lease = crypto.randomUUID();
    const leases = Object.fromEntries(active);
    leases[lease] = expiresAt;
    kv.put("bucket", { tokens: tokens - 1, updatedAt: time, leases } satisfies Bucket);
    return lease;
  }

  release(lease: string) {
    const kv = this.ctx.storage.kv;
    const bucket = kv.get<Bucket>("bucket");
    if (bucket && Object.hasOwn(bucket.leases, lease)) {
      delete bucket.leases[lease];
      kv.put("bucket", bucket);
    }
  }
}
