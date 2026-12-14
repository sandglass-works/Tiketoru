import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { now } from "../lib/time.ts";
import { signMockNotification } from "../payments/mock-webhook.ts";
import {
  commandSchema,
  PAYMENT_DEADLINE_MS,
  type PaymentCommand,
  type PaymentNotification,
  type ProviderReply,
} from "../payments/provider.ts";
import { mockOptions } from "../payments/settings.ts";

const requestSchema = z.strictObject({ command: commandSchema, options: mockOptions });
type Options = z.infer<typeof mockOptions>;
type Payment = Extract<ProviderReply, { kind: "payment" }>;
type Refund = Extract<ProviderReply, { kind: "refund" }>;
type RefundCommand = Extract<PaymentCommand, { operation: "refund" }>;

const missing = { kind: "rejected", reason: "not_found" } as const;
const conflict = { kind: "rejected", reason: "key_conflict" } as const;

// 決済ごとの模擬サービス。受付の事実はアプリの PostgreSQL と独立して残す。
export class MockPayment extends DurableObject<{ MOCK_WEBHOOK_SECRET?: string }> {
  /** 返金 ID ごとの別のインスタンスで、金額と対象が一致する再送だけを許す。 */
  claimRefund(paymentId: string, amountYen: number): boolean {
    const kv = this.ctx.storage.kv;
    const existing = kv.get<{ paymentId: string; amountYen: number }>("claim");
    if (existing) return existing.paymentId === paymentId && existing.amountYen === amountYen;
    kv.put("claim", { paymentId, amountYen });
    return true;
  }

  override async fetch(request: Request): Promise<Response> {
    const raw: unknown = await request.json();
    const { command, options } = requestSchema.parse(raw);
    if (options.unavailable) return new Response(null, { status: 503, headers: { "Mock-Acceptance": "not-accepted" } });
    const result = await this.execute(command, options);
    if (command.operation !== "status" && result.kind !== "rejected") {
      if (options.loseResponse) return new Response(null, { status: 502 });
      if (options.responseDelayMs) {
        try {
          await scheduler.wait(options.responseDelayMs, { signal: request.signal });
        } catch (error) {
          if (!request.signal.aborted) throw error;
          return new Response(null, { status: 504 });
        }
      }
    }
    return Response.json(result);
  }

  private async execute(command: PaymentCommand, options: Options): Promise<ProviderReply> {
    const storage = this.ctx.storage;
    if (command.operation === "refund") return this.refund(command);
    if (command.operation === "status") {
      if (command.refundId) return storage.kv.get<Refund>("refund:" + command.refundId) ?? missing;
      return storage.kv.get<Payment>("payment") ?? missing;
    }
    // 受付・初回の応答・通知の予約を一度に保存する。
    return storage.transaction(async (tx) => {
      let payment: Payment;
      const existing = await tx.get<Payment>("payment");
      if (command.operation === "create" || !existing) {
        if (command.amountYen === undefined) return missing;
        const receipt = await tx.get<Payment>("receipt");
        if (receipt) return receipt.amountYen === command.amountYen ? receipt : conflict;
        payment = {
          kind: "payment",
          paymentId: command.paymentId,
          providerPaymentId: "mock-" + command.paymentId,
          amountYen: command.amountYen,
          status: command.operation === "cancel" ? "canceled" : options.outcome,
        };
        await tx.put("receipt", payment);
      } else {
        if (command.amountYen !== undefined && command.amountYen !== existing.amountYen) return conflict;
        if (existing.status !== "processing") return existing;
        payment = { ...existing, status: "canceled" };
      }
      await tx.put("payment", payment);
      if (payment.status !== "processing" && Math.random() >= options.notificationLoss) {
        const event: PaymentNotification = {
          paymentId: payment.paymentId,
          providerPaymentId: payment.providerPaymentId,
          amountYen: payment.amountYen,
          status: payment.status,
          providerEventId: crypto.randomUUID(),
        };
        await tx.put("notification", event);
        await tx.setAlarm(now().getTime() + options.notificationDelayMs);
      }
      return payment;
    });
  }

  private refund(command: RefundCommand): ProviderReply {
    const kv = this.ctx.storage.kv;
    const key = "refund:" + command.refundId;
    const receipt = kv.get<Refund>(key);
    if (receipt) return receipt.amountYen === command.amountYen ? receipt : conflict;
    const payment = kv.get<Payment>("payment");
    if (!payment) return missing;
    const total = (kv.get<number>("refundedYen") ?? 0) + command.amountYen;
    if (payment.status !== "succeeded" || total > payment.amountYen)
      return { kind: "rejected", reason: "not_refundable" };
    const result: Refund = {
      kind: "refund",
      paymentId: command.paymentId,
      refundId: command.refundId,
      amountYen: command.amountYen,
      providerRefundId: "mock-" + command.refundId,
    };
    this.ctx.storage.transactionSync(() => {
      kv.put("refundedYen", total);
      kv.put(key, result);
    });
    return result;
  }

  override async alarm() {
    const event = this.ctx.storage.kv.get<PaymentNotification>("notification");
    if (!event) return;
    const secret = this.env.MOCK_WEBHOOK_SECRET;
    if (!secret) throw new Error("模擬決済の通知鍵がありません");
    const body = JSON.stringify(event);
    const signature = await signMockNotification(secret, body);
    const response = await this.ctx.exports.default.fetch("https://mock.invalid/api/webhooks/payments/mock", {
      method: "POST",
      body,
      headers: { "Content-Type": "application/json", "Mock-Signature": signature },
      signal: AbortSignal.timeout(PAYMENT_DEADLINE_MS),
    });
    if (!response.ok) throw new Error("模擬決済の通知を記録できませんでした: " + response.status);
    this.ctx.storage.kv.delete("notification");
  }
}
