import { randomBytes } from "node:crypto";
import { tokenHash } from "../db/member-auth.ts";
import { publicKeys, verifyTicket } from "../domain/ticket-qr.ts";
import { qrKeyPair } from "../../tests/lib/ticket-keys.ts";
import { env, exports } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { eq, sql } from "drizzle-orm";
import { afterEach, expect, inject, it, vi } from "vitest";
import { z } from "zod";
import type {} from "../../tests/db/worker-context.ts";
import { withDatabase } from "../db/connection.ts";
import { orderFixture, placeOrder, sendRequest } from "../../tests/workers/orders.ts";
import { ticketTypes } from "../db/schema/catalog.ts";
import { accountPurchases, orderItems, tickets } from "../db/schema/sales.ts";
import { auditLogs, outbox, payments, paymentEvents, refunds } from "../db/schema/settlement.ts";
import { signMockNotification } from "../payments/mock-webhook.ts";
import { now } from "../lib/time.ts";
import { staffCaller } from "../../tests/workers/staff.ts";
import { recordEvent } from "../db/payment-events.ts";
import { consumeMessage } from "./settlement-queue.ts";
import { inventoryName } from "../domain/inventory.ts";
import entry from "./entry.ts";
import type { ApiBindings } from "./api.ts";
import { enter, member } from "../../tests/workers/shopping.ts";

afterEach(() => vi.restoreAllMocks());

it.skipIf(!inject("workerDatabaseUrl"))(
  "2枚の発券と入場を記録し、全額返金後は以前の QR での新たな入場を拒む",
  async () => {
    if (!env.HYPERDRIVE) throw new Error("テスト用 DB が必要です");
    await withDatabase(env.HYPERDRIVE.connectionString, async (db) => {
      const keyPair = await qrKeyPair();
      const signing = { ...env, TICKET_KEYS: JSON.stringify([keyPair.private]) };
      const { buyer, holdId, performanceId, ticketTypeId } = await orderFixture(db, (request) =>
        sendRequest(request, signing),
      );
      const other = await member(db, (request) => exports.default.fetch(request));
      expect((await other("/orders", "POST", { holdId })).status).toBe(404);
      const staff = staffCaller(),
        sale = "/performances/" + performanceId;
      await enter(other, performanceId);
      const pauseKey = crypto.randomUUID();
      expect((await staff.post(sale + "/pause", { reason: "incident" }, pauseKey)).status).toBe(204);
      expect((await other(sale + "/shopping", "POST", {})).status).toBe(503);
      const waiting = await member(db);
      expect((await waiting(sale + "/queue", "POST", { turnstileToken: "dummy" })).status).toBe(201);
      await expect.poll(async () => (await waiting(sale + "/queue")).json()).toMatchObject({ state: "paused" });
      const key = crypto.randomUUID();
      const [first, replay] = await Promise.all([
        buyer("/orders", "POST", { holdId }, key),
        buyer("/orders", "POST", { holdId }, key),
      ]);
      expect([first.status, replay.status]).toEqual([201, 201]);
      const receipt = await first.json();
      expect(await replay.json()).toEqual(receipt);
      const { orderId, paymentId } = z.object({ orderId: z.uuid(), paymentId: z.uuid() }).parse(receipt);
      const path = "/orders/" + orderId;
      expect((await other(path)).status).toBe(404);
      expect((await buyer("/orders", "POST", { holdId })).status).toBe(409);
      expect((await buyer(path + "/payments", "POST", {})).status).toBe(409);
      await expect
        .poll(async () => (await (await buyer(path)).json()) as unknown, { timeout: 12000, interval: 300 })
        .toMatchObject({ status: "confirmed", totalYen: 3000 });
      expect((await staff.post(sale + "/resume", {})).status).toBe(204);
      expect((await staff.post(sale + "/pause", { reason: "incident" }, pauseKey)).status).toBe(204);
      expect((await other(sale + "/shopping", "POST", {})).status).toBe(201);
      await expect
        .poll(async () => (await waiting(sale + "/queue")).json(), { timeout: 6000 })
        .toMatchObject({ state: "admitted" });
      const issued = await db
        .select({ id: tickets.id })
        .from(tickets)
        .innerJoin(orderItems, eq(tickets.orderItemId, orderItems.id))
        .where(eq(orderItems.orderId, orderId));
      expect(issued).toHaveLength(2);
      const [ticket] = issued;
      if (!ticket) throw new Error("発券されたチケットが必要です");
      const detail = "/tickets/" + ticket.id;
      const { qr } = z.object({ qr: z.string() }).parse(await (await buyer(detail)).json());
      const keys = publicKeys.parse(await (await buyer("/gate/keys")).json());
      expect(await verifyTicket(keys, qr, performanceId)).toBe(ticket.id);
      const deviceId = crypto.randomUUID(),
        token = randomBytes(32).toString("base64url");
      const scan = { qr, scanId: crypto.randomUUID(), scannedAt: now().toISOString() };
      const origin = "https://example.com";
      const sync = (scans: (typeof scan)[]) =>
        sendRequest(
          new Request(origin + "/api/gate/scans", {
            method: "POST",
            headers: {
              Origin: origin,
              Authorization: "Bearer " + deviceId + "." + token,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ scans }),
          }),
          { ...signing, GATE_DEVICES: JSON.stringify([{ deviceId, performanceId, hash: tokenHash(token) }]) },
        );
      expect(await (await sync([scan])).json()).toEqual({ results: [{ scanId: scan.scanId, result: "accepted" }] });
      expect(await (await buyer(detail)).json()).toMatchObject({ status: "used", qr: null });
      expect(
        await db.select({ sold: ticketTypes.sold }).from(ticketTypes).where(eq(ticketTypes.id, ticketTypeId)),
      ).toEqual([{ sold: 2 }]);
      expect(
        await db
          .select({ quantity: accountPurchases.quantity })
          .from(accountPurchases)
          .where(eq(accountPurchases.performanceId, performanceId)),
      ).toEqual([{ quantity: 2 }]);
      expect(await db.select().from(payments).where(eq(payments.orderId, orderId))).toHaveLength(1);
      await expect
        .poll(
          async () =>
            (
              await db
                .select()
                .from(outbox)
                .where(sql`${outbox.payload}->>'orderId' = ${orderId}`)
            ).filter((r) => r.sentAt).length,
          { timeout: 8000 },
        )
        .toBe(2);

      const refundPath = path + "/refund",
        reason = { reason: "purchase_canceled" },
        refundKey = crypto.randomUUID();
      const results = await Promise.all([
        staff.post(refundPath, reason, refundKey),
        staff.post(refundPath, reason, refundKey),
      ]);
      expect(results.map((r) => r.status)).toEqual([202, 202]);
      expect(await results[0]?.json()).toEqual(await results[1]?.json());
      expect((await staff.post(refundPath, reason)).status).toBe(409);
      expect(await db.select().from(refunds).where(eq(refunds.paymentId, paymentId))).toHaveLength(1);
      expect(
        (await db.select().from(auditLogs).where(eq(auditLogs.actorId, staff.staffId))).map((a) => a.action).sort(),
      ).toEqual(["pauseSales", "refund_requested", "resumeSales"]);
      await expect
        .poll(async () => await (await buyer(path)).json(), { timeout: 8000, interval: 300 })
        .toMatchObject({ status: "refunded" });
      for (const { id } of issued) {
        expect(await (await buyer("/tickets/" + id)).json()).toMatchObject({ status: "void", qr: null });
      }
      const pool = exports.StockPool.getByName(inventoryName(performanceId, ticketTypeId, 0));
      await expect.poll(async () => (await pool.counts()).sold, { timeout: 8000 }).toBe(0);
      expect((await db.select().from(ticketTypes).where(eq(ticketTypes.id, ticketTypeId)))[0]?.sold).toBe(0);
      expect(
        (await db.select().from(accountPurchases).where(eq(accountPurchases.performanceId, performanceId)))[0]
          ?.quantity,
      ).toBe(0);
      const nextScan = { ...scan, scanId: crypto.randomUUID() };
      expect(await (await sync([nextScan, scan])).json()).toEqual({
        results: [
          { scanId: nextScan.scanId, result: "void" },
          { scanId: scan.scanId, result: "accepted" },
        ],
      });
    });
  },
  25000,
);

it("決済 Webhook の署名が不正なら DB に到達する前に拒否する", async () => {
  const response = await exports.default.fetch("https://example.com/api/webhooks/payments/mock", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  expect(response.status).toBe(403);
});

it.skipIf(!inject("workerDatabaseUrl"))(
  "流量枠が戻れば同じ試行を再開し、取りやめ後の遅延成功を返金に一度だけ回す",
  async () => {
    if (!env.HYPERDRIVE || !env.MOCK_WEBHOOK_SECRET) throw new Error("模擬決済と DB が必要です");
    const secret = env.MOCK_WEBHOOK_SECRET;
    await withDatabase(env.HYPERDRIVE.connectionString, async (db) => {
      let unavailable = true;
      const { buyer, holdId, performanceId, shard } = await orderFixture(db, (request) =>
        sendRequest(request, {
          ...env,
          MOCK_PAYMENT_OPTIONS: JSON.stringify({ unavailable, outcome: "processing", notificationLoss: 1 }),
        }),
      );
      const key = crypto.randomUUID();
      const start = () => buyer("/orders", "POST", { holdId }, key);
      const busy = await start();
      expect(busy.status).toBe(503);
      expect(busy.headers.has("Retry-After")).toBe(true);
      unavailable = false;
      const response = await start();
      expect(response.status).toBe(201);
      const { paymentId, orderId } = z.object({ paymentId: z.uuid(), orderId: z.uuid() }).parse(await response.json());
      const path = "/orders/" + orderId;
      expect((await buyer(path + "/cancel", "POST", {})).status).toBe(202);
      expect(await (await buyer(path)).json()).toMatchObject({ status: "canceled" });
      expect((await shard.report()).occupied).toBe(0);
      expect((await buyer(path + "/cancel", "POST", {})).status).toBe(202);
      expect(await db.select().from(payments).where(eq(payments.orderId, orderId))).toHaveLength(1);
      const providerEventId = crypto.randomUUID();
      const body = JSON.stringify({
        paymentId,
        providerPaymentId: "mock-" + paymentId,
        providerEventId,
        amountYen: 3000,
        status: "succeeded",
      });
      const signature = await signMockNotification(secret, body);
      const notify = (bindings: ApiBindings) =>
        sendRequest(
          new Request("https://example.com/api/webhooks/payments/mock", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Mock-Signature": signature },
            body,
          }),
          bindings,
        );
      expect((await notify({ ...env, HYPERDRIVE: undefined })).status).toBe(503);
      expect(
        (
          await notify({
            ...env,
            PAYMENT_EVENTS: {
              send: async () => {
                throw new Error("一時的な配送失敗");
              },
            },
          })
        ).status,
      ).toBe(500);
      const [saved] = await db.select().from(paymentEvents).where(eq(paymentEvents.providerEventId, providerEventId));
      if (!saved) throw new Error("保存済みの通知が必要です");
      for (let i = 0; i < 2; i++) expect((await notify(env)).status).toBe(204);
      await expect
        .poll(async () => await (await buyer(path)).json(), { timeout: 9000, interval: 300 })
        .toMatchObject({ status: "refund_pending" });
      expect(await db.select().from(tickets).where(eq(tickets.performanceId, performanceId))).toHaveLength(0);
      const ctx = createExecutionContext();
      const batch = createMessageBatch(env.SETTLEMENT_QUEUES.payments, [
        { id: "duplicate", body: { eventId: saved.id }, timestamp: now(), attempts: 2 },
        { id: "missing", body: { eventId: crypto.randomUUID() }, timestamp: now(), attempts: 2 },
      ]);
      await entry.queue(batch, env, ctx);
      expect(await getQueueResult(batch, ctx)).toMatchObject({
        explicitAcks: ["duplicate"],
        retryMessages: [{ msgId: "missing" }],
      });
      expect(await db.select().from(refunds).where(eq(refunds.paymentId, paymentId))).toHaveLength(1);
    });
  },
  20000,
);

it.skipIf(!inject("workerDatabaseUrl"))(
  "拒否後は同じ注文で再決済でき、結果不明の試行は照合まで新しい請求を作らない",
  async () => {
    if (!env.HYPERDRIVE) throw new Error("テスト用 DB が必要です");
    await withDatabase(env.HYPERDRIVE.connectionString, async (db) => {
      let first = true;
      const { buyer, holdId } = await orderFixture(db, (request) =>
        sendRequest(request, {
          ...env,
          MOCK_PAYMENT_OPTIONS: JSON.stringify(
            first
              ? { outcome: "failed" }
              : {
                  outcome: "succeeded",
                  loseResponse: !new URL(request.url).pathname.endsWith("/cancel"),
                  notificationLoss: 1,
                },
          ),
        }),
      );
      const { orderId, paymentId } = await placeOrder(buyer, holdId);
      const path = "/orders/" + orderId;
      await expect
        .poll(async () => (await db.select().from(payments).where(eq(payments.id, paymentId)))[0]?.status, {
          timeout: 8000,
          interval: 300,
        })
        .toBe("failed");
      expect(await (await buyer(path)).json()).toMatchObject({ canRetryPayment: true });
      first = false;
      const key = crypto.randomUUID();
      const retry = () => buyer(path + "/payments", "POST", {}, key);
      const attempt = await retry();
      expect(attempt.status).toBe(201);
      expect(await (await retry()).json()).toEqual(await attempt.json());
      expect((await buyer(path + "/payments", "POST", {})).status).toBe(409);
      expect(await (await buyer(path)).json()).toMatchObject({ status: "pending_payment", canRetryPayment: false });
      const attempts = await db.select().from(payments).where(eq(payments.orderId, orderId));
      expect(attempts.map((row) => row.status).sort()).toEqual(["failed", "unknown"]);
      // 取り消し照会が既に成功した決済を見つけたら、通知と同じ確定経路へ渡す。
      expect((await buyer(path + "/cancel", "POST", {})).status).toBe(202);
      await expect
        .poll(async () => await (await buyer(path)).json(), { timeout: 8000, interval: 300 })
        .toMatchObject({ status: "confirmed" });
    });
  },
  20000,
);

it.skipIf(!inject("workerDatabaseUrl"))(
  "在庫確定後と枠返却前の中断を成功通知の再配送で回復し、発券を一度で終える",
  async () => {
    if (!env.HYPERDRIVE) throw new Error("テスト用 DB が必要です");
    await withDatabase(env.HYPERDRIVE.connectionString, async (db) => {
      const { buyer, holdId, ticketTypeId, performanceId, shard } = await orderFixture(db, (request) =>
        sendRequest(request, {
          ...env,
          MOCK_PAYMENT_OPTIONS: JSON.stringify({ notificationLoss: 1 }),
        }),
      );
      const { orderId, paymentId } = await placeOrder(buyer, holdId);
      const eventId = await recordEvent(db, "mock", {
        paymentId,
        amountYen: 3000,
        providerEventId: crypto.randomUUID(),
        providerPaymentId: "mock-" + paymentId,
        status: "succeeded",
      });
      let interruptCommit = true;
      const writeDataPoint = vi.fn();
      const bindings: ApiBindings = {
        ...env,
        BUSINESS_METRICS: { writeDataPoint },
        shoppingRuntime: {
          cache: () => caches.open("test"),
          shopper: (name) =>
            new Proxy(exports.ShopperSession.getByName(name), {
              get(target, prop) {
                if (prop === "finishOrder")
                  return () => {
                    throw new Error("入場枠の返却前の中断");
                  };
                if (prop === "commit" && interruptCommit)
                  return async (id: string) => {
                    expect(await target.commit(id)).toBe(true);
                    interruptCommit = false;
                    throw new Error("在庫確定直後の中断");
                  };
                return Reflect.get(target, prop);
              },
            }),
        },
      };
      await expect(consumeMessage(bindings, env.SETTLEMENT_QUEUES.payments, { eventId })).rejects.toThrow(
        "在庫確定直後の中断",
      );
      expect(await (await buyer("/orders/" + orderId)).json()).toMatchObject({ status: "pending_payment" });
      expect((await exports.StockPool.getByName(inventoryName(performanceId, ticketTypeId, 0)).counts()).sold).toBe(2);
      await expect(consumeMessage(bindings, env.SETTLEMENT_QUEUES.payments, { eventId })).rejects.toThrow(
        "入場枠の返却前の中断",
      );
      expect(await (await buyer("/orders/" + orderId)).json()).toMatchObject({ status: "confirmed" });
      expect((await shard.report()).occupied).toBe(1);
      await expect(consumeMessage(bindings, env.SETTLEMENT_QUEUES.payments, { eventId })).rejects.toThrow(
        "入場枠の返却前の中断",
      );
      expect(writeDataPoint.mock.calls).toEqual([[{ indexes: ["confirmed"], blobs: ["confirmed"], doubles: [1] }]]);
      await env.PAYMENT_EVENTS.send({ eventId });
      await expect.poll(async () => (await shard.report()).occupied, { timeout: 8000, interval: 300 }).toBe(0);
      expect(await db.select().from(tickets).where(eq(tickets.performanceId, performanceId))).toHaveLength(2);
    });
  },
  15000,
);
