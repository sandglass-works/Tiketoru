import Stripe from "stripe";
import { z } from "zod";
import { now } from "../lib/time.ts";
import {
  notificationSchema,
  PAYMENT_DEADLINE_MS,
  PaymentUnavailable,
  type PaymentCommand,
  type PaymentRequest,
  type ProviderOperations,
  type ProviderReply,
} from "./provider.ts";

export interface StripeAttempt {
  orderId: string;
  amountYen: number;
  providerPaymentId: string | null;
  createdAt: Date;
  expiresAt: Date;
  lookupAfter: string | null;
}
export interface StripeRecords {
  attempt(paymentId: string): Promise<StripeAttempt>;
  remember(paymentId: string, sessionId: string): Promise<void>;
  advance(paymentId: string, previous: string | null, next: string | null): Promise<void>;
  startRefund(paymentId: string, refundId: string): Promise<Date>;
}
export interface StripeSettings {
  key: string;
  secret: string;
  origin: string;
  live: boolean;
}

const uncertain = { kind: "unknown", reason: "invalid_response" } as const;
const DAY_MS = 24 * 60 * 60_000;
const integration = "tiketoru";
const checkout = z.object({
  id: z.string().min(1),
  object: z.literal("checkout.session"),
  metadata: z.object({ integration: z.literal(integration) }),
  mode: z.literal("payment"),
  livemode: z.boolean(),
  client_reference_id: z.uuid(),
  currency: z.literal("jpy"),
  amount_total: z.int().nonnegative(),
  status: z.enum(["open", "complete", "expired"]),
  payment_status: z.enum(["paid", "no_payment_required", "unpaid"]),
  payment_intent: z.string().nullable(),
  url: z.url({ protocol: /^https$/ }).nullable(),
});
type Checkout = z.infer<typeof checkout>;

function payment(session: Checkout): Extract<ProviderReply, { kind: "payment" }> {
  const paid =
    session.payment_status === "paid" ||
    (session.amount_total === 0 && session.payment_status === "no_payment_required");
  if (session.payment_status === "paid" && session.status !== "complete")
    throw new Error("Checkout の入金と完了状態が一致しません");
  const pending = session.status === "expired" ? "canceled" : "requires_action";
  const status = session.status === "complete" ? (paid ? "succeeded" : "processing") : pending;
  return {
    kind: "payment",
    paymentId: session.client_reference_id,
    providerPaymentId: session.id,
    amountYen: session.amount_total,
    status,
    ...(session.status === "open" && session.url ? { nextAction: session.url } : {}),
  };
}

async function lookupSession(
  stripe: Stripe,
  records: StripeRecords,
  request: PaymentRequest,
  attempt: StripeAttempt,
  paymentId: string,
) {
  const knownId = attempt.providerPaymentId;
  if (knownId) return request(() => stripe.checkout.sessions.retrieve(knownId));
  // 期限をまたいで増えた先頭ページも確認してから「存在しない」と判定する。
  const lastCreation = attempt.expiresAt.getTime() + PAYMENT_DEADLINE_MS + 60_000;
  const closed = now().getTime() > lastCreation;
  const prefix = closed ? "closed:" : "open:";
  const cursor = attempt.lookupAfter?.startsWith(prefix) ? attempt.lookupAfter.slice(prefix.length) : undefined;
  const page = await request(() =>
    stripe.checkout.sessions.list({
      created: { gte: Math.floor(attempt.createdAt.getTime() / 1000) - 60, lte: Math.ceil(lastCreation / 1000) },
      limit: 100,
      ...(cursor ? { starting_after: cursor } : {}),
    }),
  );
  if (typeof page.has_more !== "boolean" || !Array.isArray(page.data))
    throw new Error("Stripe の Session 一覧が不正です");
  const found = page.data.find(
    (session) => session.client_reference_id === paymentId && session.metadata?.["integration"] === integration,
  );
  if (found) return found;
  const last = page.data.at(-1);
  if (page.has_more && !last) throw new Error("Stripe の一覧に続きの位置がありません");
  const next = page.has_more && last ? prefix + last.id : null;
  await records.advance(paymentId, attempt.lookupAfter, next);
  return closed && !page.has_more ? "absent" : null;
}

async function refundReceipt(
  stripe: Stripe,
  request: PaymentRequest,
  session: Checkout,
  refundId: string,
  create: boolean,
) {
  const { client_reference_id: paymentId, amount_total: amountYen, payment_intent: intent } = session;
  if (payment(session).status !== "succeeded") return uncertain;
  // 無料の Checkout は PaymentIntent も返金取引も作らない。
  if (amountYen === 0 && !intent)
    return { kind: "refund", paymentId, refundId, amountYen, providerRefundId: "zero-" + refundId } as const;
  if (!intent) return uncertain;
  let refund: Stripe.Refund | undefined;
  if (create) {
    refund = await request(() =>
      stripe.refunds.create(
        { payment_intent: intent, amount: amountYen, metadata: { refundId } },
        { idempotencyKey: refundId },
      ),
    );
  } else {
    // この注文は全額返金のみ。部分返金があっても、同じ ID の記録だけを採る。
    let after: string | undefined;
    do {
      const page = await request(() =>
        stripe.refunds.list({ payment_intent: intent, limit: 100, starting_after: after }),
      );
      refund = page.data.find((item) => item.metadata?.["refundId"] === refundId);
      after = page.has_more ? page.data.at(-1)?.id : undefined;
    } while (!refund && after);
  }
  if (
    !refund ||
    refund.status !== "succeeded" ||
    refund.payment_intent !== intent ||
    refund.metadata?.["refundId"] !== refundId ||
    refund.currency !== "jpy" ||
    refund.amount !== amountYen ||
    !refund.id
  )
    return uncertain;
  return { kind: "refund", paymentId, refundId, amountYen, providerRefundId: refund.id } as const;
}

export function stripeOperations(settings: StripeSettings, records: StripeRecords): ProviderOperations {
  const http = (signal?: AbortSignal) =>
    new Stripe(settings.key, {
      httpClient: Stripe.createFetchHttpClient(async (url, init) => {
        // SDK は一部の接続エラーを maxNetworkRetries が0でも再送する。受付不明として照合に戻す。
        try {
          return await fetch(url, { ...init, signal: signal ?? init?.signal });
        } catch {
          throw new Error("Stripe の応答を受け取れません");
        }
      }),
      maxNetworkRetries: 0,
      timeout: PAYMENT_DEADLINE_MS,
      telemetry: false,
    });
  const webhooks = http().webhooks;
  function checked(raw: unknown, paymentId: string, attempt: StripeAttempt) {
    const session = checkout.parse(raw);
    if (
      session.client_reference_id !== paymentId ||
      session.amount_total !== attempt.amountYen ||
      session.livemode !== settings.live ||
      (attempt.providerPaymentId && attempt.providerPaymentId !== session.id)
    )
      throw new Error("決済試行と Checkout が一致しません");
    return session;
  }
  return {
    async execute(command: PaymentCommand, signal, request) {
      const { paymentId } = command;
      const attempt = await records.attempt(paymentId);
      const stripe = http(signal);
      if ("amountYen" in command && command.amountYen !== undefined && command.amountYen !== attempt.amountYen)
        return { kind: "rejected", reason: "key_conflict" };
      if (command.operation === "create" && !attempt.providerPaymentId) {
        const raw = await request(() => {
          if (now() >= attempt.expiresAt) throw new PaymentUnavailable();
          return stripe.checkout.sessions.create(
            {
              mode: "payment",
              metadata: { integration },
              allowed_payment_method_types: ["card"],
              client_reference_id: paymentId,
              adaptive_pricing: { enabled: false },
              line_items: [
                {
                  quantity: 1,
                  price_data: {
                    currency: "jpy",
                    unit_amount: attempt.amountYen,
                    product_data: { name: "公演チケット" },
                  },
                },
              ],
              success_url: new URL("/api/orders/" + attempt.orderId, settings.origin).href,
            },
            { idempotencyKey: paymentId },
          );
        });
        const created = checked(raw, paymentId, attempt);
        await records.remember(paymentId, created.id);
        return payment(created);
      }
      const raw = await lookupSession(stripe, records, request, attempt, paymentId);
      if (raw === "absent" && (command.operation === "cancel" || (command.operation === "status" && !command.refundId)))
        return { kind: "absent", paymentId };
      if (!raw || raw === "absent") return uncertain;
      const session = checked(raw, paymentId, attempt);
      if (!attempt.providerPaymentId) await records.remember(paymentId, session.id);
      if (command.operation === "refund" || (command.operation === "status" && command.refundId)) {
        const refundId = command.refundId;
        if (!refundId) throw new Error("返金 ID が必要です");
        const first = command.operation === "refund" ? await records.startRefund(paymentId, refundId) : null;
        // API v1 のキーの保持保証は24時間。初回送信時刻を基に、期限後は読み取りだけにする。
        return refundReceipt(
          stripe,
          request,
          session,
          refundId,
          first !== null && now().getTime() + PAYMENT_DEADLINE_MS < first.getTime() + DAY_MS,
        );
      }
      if (command.operation === "cancel" && session.status === "open") {
        let current: Stripe.Checkout.Session;
        try {
          current = await request(() => stripe.checkout.sessions.expire(session.id));
        } catch (error) {
          if (!(error instanceof Stripe.errors.StripeInvalidRequestError)) throw error;
          current = await request(() => stripe.checkout.sessions.retrieve(session.id));
        }
        if (current.id !== session.id) return uncertain;
        return payment(checked(current, paymentId, attempt));
      }
      return payment(session);
    },
    async verifyNotification(body, signature) {
      if (!signature) return null;
      try {
        const event = await webhooks.constructEventAsync(
          body,
          signature,
          settings.secret,
          undefined,
          Stripe.createSubtleCryptoProvider(),
        );
        if (event.livemode !== settings.live) return null;
        if (event.type !== "checkout.session.completed" && event.type !== "checkout.session.expired") return "ignored";
        if (event.data.object.metadata?.["integration"] !== integration) return "ignored";
        const session = checkout.parse(event.data.object);
        if (
          session.livemode !== settings.live ||
          (event.type === "checkout.session.completed" ? session.status !== "complete" : session.status !== "expired")
        )
          return null;
        return notificationSchema.parse({ ...payment(session), providerEventId: event.id });
      } catch {
        return null;
      }
    },
  };
}
