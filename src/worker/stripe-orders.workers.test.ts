import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import Stripe from "stripe";
import { eq } from "drizzle-orm";
import { afterEach, expect, inject, it, vi } from "vitest";
import { z } from "zod";
import { orderFixture, sendRequest } from "../../tests/workers/orders.ts";
import { withDatabase } from "../db/connection.ts";
import { staffCaller } from "../../tests/workers/staff.ts";
import { payments, paymentEvents, refunds } from "../db/schema/settlement.ts";
import { tickets } from "../db/schema/sales.ts";
import { now } from "../lib/time.ts";
import { PaymentUnavailable } from "../payments/provider.ts";
import entry from "./entry.ts";
import type { ApiBindings } from "./api.ts";
import { paymentProvider } from "./payment-provider.ts";

const stripeEnv = {
  ...env,
  STRIPE_MODE: "sandbox",
  PAYMENT_PROVIDER: "stripe",
  STRIPE_SECRET_KEY: "sk_test_dummy",
  STRIPE_WEBHOOK_SECRET: "dummy-signing-secret",
  STRIPE_RETURN_ORIGIN: "https://example.com",
};
afterEach(() => vi.restoreAllMocks());

async function deliverRefund(outboxId: string, bindings: ApiBindings) {
  const ctx = createExecutionContext();
  const batch = createMessageBatch(env.SETTLEMENT_QUEUES.outbox, [
    { id: outboxId, body: { outboxId }, timestamp: now(), attempts: 1 },
  ]);
  await entry.queue(batch, bindings, ctx);
  return getQueueResult(batch, ctx);
}

it("新しい注文の決済先を選び、保存済み試行にはその試行の決済先を使う", () => {
  const ctx = createExecutionContext();
  expect(paymentProvider(stripeEnv, ctx).name).toBe("stripe");
  expect(paymentProvider(stripeEnv, ctx, undefined, "mock").name).toBe("mock");
  expect(() => paymentProvider({ ...stripeEnv, STRIPE_MODE: "live" }, ctx)).toThrow(PaymentUnavailable);
  expect(() => paymentProvider({ ...stripeEnv, STRIPE_WEBHOOK_SECRET: undefined }, ctx)).toThrow(PaymentUnavailable);
});

it.skipIf(!inject("workerDatabaseUrl"))(
  "Checkout の署名済み通知と運営スタッフの返金を再配送しても、発券と返金完了の計測は一度",
  async () => {
    if (!env.HYPERDRIVE) throw new Error("テスト用 DB が必要です");
    await withDatabase(env.HYPERDRIVE.connectionString, async (db) => {
      const { buyer, holdId, performanceId } = await orderFixture(db, (request) => sendRequest(request, stripeEnv));
      const session = {
        object: "checkout.session",
        metadata: { integration: "tiketoru" },
        id: "cs_" + crypto.randomUUID(),
        mode: "payment",
        livemode: false,
        amount_total: 3000,
        currency: "jpy",
        payment_status: "unpaid",
        status: "open",
        payment_intent: null,
        url: "https://example.com/checkout",
      };
      const network = vi
        .spyOn(globalThis, "fetch")
        .mockClear()
        .mockImplementation(async (_url, init) => {
          const paymentId = new URLSearchParams(String(init?.body)).get("client_reference_id");
          return Response.json({ ...session, client_reference_id: paymentId });
        });
      const key = crypto.randomUUID();
      const start = () => buyer("/orders", "POST", { holdId }, key);
      const created = await start();
      expect(created.status).toBe(201);
      const response = z
        .object({ orderId: z.uuid(), paymentId: z.uuid(), nextAction: z.string() })
        .parse(await created.json());
      expect(response.nextAction).toBe(session.url);
      expect(await (await start()).json()).toMatchObject(response);
      expect(network).toHaveBeenCalledTimes(1);
      const { orderId, paymentId } = response;
      expect(await db.select().from(payments).where(eq(payments.id, paymentId))).toMatchObject([
        { provider: "stripe", providerPaymentId: session.id },
      ]);
      expect(await (await buyer("/orders/" + orderId)).json()).toMatchObject({ status: "pending_payment" });
      const event = {
        object: "event",
        id: "evt_" + crypto.randomUUID(),
        type: "checkout.session.completed",
        livemode: false,
        data: {
          object: {
            ...session,
            client_reference_id: paymentId,
            status: "complete",
            payment_status: "paid",
            payment_intent: "pi_dummy",
            url: null,
          },
        },
      };
      const body = JSON.stringify(event);
      const signature = await new Stripe(stripeEnv.STRIPE_SECRET_KEY).webhooks.generateTestHeaderStringAsync({
        payload: body,
        secret: stripeEnv.STRIPE_WEBHOOK_SECRET,
        cryptoProvider: Stripe.createSubtleCryptoProvider(),
      });
      // ステージングを模擬へ切り替えた後も Stripe の通知を元の決済に届ける。
      const notify = (raw: string) =>
        sendRequest(
          new Request("https://example.com/api/webhooks/payments/stripe", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Stripe-Signature": signature },
            body: raw,
          }),
          { ...stripeEnv, PAYMENT_PROVIDER: "mock" },
        );
      expect((await notify(body + " ")).status).toBe(403);
      expect(await db.select().from(paymentEvents).where(eq(paymentEvents.providerEventId, event.id))).toHaveLength(0);
      expect((await notify(body)).status).toBe(204);
      expect((await notify(body)).status).toBe(204);
      await expect
        .poll(async () => await (await buyer("/orders/" + orderId)).json(), { timeout: 10000, interval: 250 })
        .toMatchObject({ status: "confirmed" });
      expect(await db.select().from(paymentEvents).where(eq(paymentEvents.providerEventId, event.id))).toHaveLength(1);
      expect(await db.select().from(tickets).where(eq(tickets.performanceId, performanceId))).toHaveLength(2);

      const staff = staffCaller(["refundOrder"]);
      const deliveries: { outboxId: string }[] = [];
      const requested = await staff.post(
        "/orders/" + orderId + "/refund",
        { reason: "purchase_canceled" },
        crypto.randomUUID(),
        { ...staff.bindings, OUTBOX_QUEUE: { send: async (body) => deliveries.push(body) } },
      );
      expect(requested.status).toBe(202);
      const { refundId } = z.object({ refundId: z.uuid() }).parse(await requested.json());
      expect(deliveries).toHaveLength(1);
      const [delivery] = deliveries;
      if (!delivery) throw new Error("運営スタッフの返金依頼が必要です");
      const { outboxId } = delivery;

      const receipt = {
        id: "re_" + refundId,
        amount: session.amount_total,
        currency: session.currency,
        payment_intent: event.data.object.payment_intent,
        metadata: { refundId },
      };
      const postedKeys: (string | null)[] = [];
      let completedReads = 0;
      let succeeded = false;
      network.mockImplementation(async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/v1/checkout/sessions/" + session.id) return Response.json(event.data.object);
        if (path !== "/v1/refunds") throw new Error("予定外の Stripe リクエストです");
        if (init?.method === "POST") {
          postedKeys.push(new Headers(init.headers).get("idempotency-key"));
          return Response.json({ ...receipt, status: "pending" });
        }
        if (succeeded) {
          // 両配送に完了を返してから DB を更新させ、同じ返金を同時に確定する。
          completedReads++;
          await vi.waitUntil(() => completedReads >= 2, { timeout: 3000 });
        }
        return Response.json({ data: [{ ...receipt, status: succeeded ? "succeeded" : "pending" }], has_more: false });
      });
      const writeDataPoint = vi.fn();
      const deliver = () =>
        deliverRefund(outboxId, { ...stripeEnv, PAYMENT_PROVIDER: "mock", BUSINESS_METRICS: { writeDataPoint } });
      expect(await deliver()).toMatchObject({ retryMessages: [{ msgId: outboxId }] });
      expect(postedKeys).toEqual([refundId]);
      expect(writeDataPoint).not.toHaveBeenCalled();
      expect(await (await buyer("/orders/" + orderId)).json()).toMatchObject({ status: "refund_pending" });

      // Stripe のキー保持期間を越えた再配送では、保存済みの返金を照会する。
      await db
        .update(refunds)
        .set({ firstSubmittedAt: new Date(now().getTime() - 25 * 3600_000) })
        .where(eq(refunds.id, refundId));
      succeeded = true;
      const untilAck = () =>
        vi.waitFor(async () => expect(await deliver()).toMatchObject({ explicitAcks: [outboxId] }), {
          interval: 150,
          timeout: 4000,
        });
      await Promise.all([untilAck(), untilAck()]);
      expect(await deliver()).toMatchObject({ explicitAcks: [outboxId] });
      expect(completedReads).toBe(2);
      expect(postedKeys).toEqual([refundId]);
      expect(await (await buyer("/orders/" + orderId)).json()).toMatchObject({ status: "refunded" });
      expect(writeDataPoint.mock.calls).toEqual([[{ indexes: ["refunded"], blobs: ["refunded"], doubles: [1] }]]);
    });
  },
  20000,
);
