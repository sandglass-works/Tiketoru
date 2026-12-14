import { randomBytes } from "node:crypto";
import { tokenHash } from "../db/member-auth.ts";
import { publicKeys, verifyTicket } from "../domain/ticket-qr.ts";
import { qrKeyPair } from "../../tests/lib/ticket-keys.ts";
import { env, exports } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult, waitOnExecutionContext } from "cloudflare:test";
import { eq, sql } from "drizzle-orm";
import { afterEach, expect, inject, it, vi } from "vitest";
import { z } from "zod";
import type {} from "../../tests/db/worker-context.ts";
import { withDatabase, type Database } from "../db/connection.ts";
import { generalSale } from "../../tests/db/sale.ts";
import { ticketTypes } from "../db/schema/catalog.ts";
import { accountPurchases, orderItems, tickets } from "../db/schema/sales.ts";
import { outbox, payments, paymentEvents, refunds } from "../db/schema/settlement.ts";
import { signMockNotification } from "../payments/mock-webhook.ts";
import { now } from "../lib/time.ts";
import { recordEvent } from "../db/payment-events.ts";
import { consumeMessage } from "./settlement-queue.ts";
import { inventoryName } from "../domain/inventory.ts";
import entry from "./entry.ts";
import type { ApiBindings } from "./api.ts";
import { member, enter, siteverify } from "../../tests/workers/shopping.ts";
import { shardIndex, shardName } from "../domain/queue.ts";

afterEach(() => vi.restoreAllMocks());

async function fixture(db: Database, sender = (request: Request) => sendRequest(request, env)) {
  const { performanceId, ticketTypeId } = await generalSale(db, inject("shoppingFixture").performanceId, 1500);
  const buyer = await member(db, sender),
    base = "/performances/" + performanceId;
  siteverify();
  await enter(buyer, performanceId);
  expect((await buyer(base + "/shopping", "POST", {})).status).toBe(201);
  const held = await buyer(base + "/holds", "POST", { ticketTypeId, quantity: 2 });
  const { holdId } = z.object({ holdId: z.string() }).parse(await held.json());
  const shard = exports.QueueShard.getByName(shardName(performanceId, await shardIndex(buyer.id)));
  expect((await shard.report()).occupied).toBe(1);
  return { buyer, holdId, performanceId, ticketTypeId, shard };
}

async function placeOrder(buyer: Awaited<ReturnType<typeof member>>, holdId: string) {
  const response = await buyer("/orders", "POST", { holdId });
  expect(response.status).toBe(201);
  return z.object({ orderId: z.uuid(), paymentId: z.uuid() }).parse(await response.json());
}

async function sendRequest(request: Request, bindings: ApiBindings) {
  const ctx = createExecutionContext();
  const response = await entry.fetch(request, bindings, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

it.skipIf(!inject("workerDatabaseUrl"))(
  "会員の仮押さえから模擬決済・Queues で2枚を発券し、入場口で使用済みにする",
  async () => {
    if (!env.HYPERDRIVE) throw new Error("テスト用 DB が必要です");
    await withDatabase(env.HYPERDRIVE.connectionString, async (db) => {
      const keyPair = await qrKeyPair();
      const signing = { ...env, TICKET_KEYS: JSON.stringify([keyPair.private]) };
      const { buyer, holdId, performanceId, ticketTypeId, shard } = await fixture(db, (request) =>
        sendRequest(request, signing),
      );
      const other = await member(db, (request) => exports.default.fetch(request));
      expect((await other("/orders", "POST", { holdId })).status).toBe(404);
      const key = crypto.randomUUID();
      const [first, replay] = await Promise.all([
        buyer("/orders", "POST", { holdId }, key),
        buyer("/orders", "POST", { holdId }, key),
      ]);
      expect([first.status, replay.status]).toEqual([201, 201]);
      const receipt = await first.json();
      expect(await replay.json()).toEqual(receipt);
      const { orderId } = z.object({ orderId: z.uuid() }).parse(receipt);
      const path = "/orders/" + orderId;
      expect((await other(path)).status).toBe(404);
      expect((await buyer("/orders", "POST", { holdId })).status).toBe(409);
      expect((await buyer(path + "/payments", "POST", {})).status).toBe(409);
      await expect
        .poll(async () => (await (await buyer(path)).json()) as unknown, { timeout: 12000, interval: 300 })
        .toMatchObject({ status: "confirmed", totalYen: 3000 });
      await expect.poll(async () => (await shard.report()).occupied).toBe(0);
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
      const sync = await sendRequest(
        new Request(origin + "/api/gate/scans", {
          method: "POST",
          headers: {
            Origin: origin,
            Authorization: "Bearer " + deviceId + "." + token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ scans: [scan] }),
        }),
        { ...signing, GATE_DEVICES: JSON.stringify([{ deviceId, performanceId, hash: tokenHash(token) }]) },
      );
      expect(await sync.json()).toEqual({ results: [{ scanId: scan.scanId, result: "accepted" }] });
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
      const { buyer, holdId, performanceId, shard } = await fixture(db, (request) =>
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
      const { buyer, holdId } = await fixture(db, (request) =>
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
      first = false;
      const key = crypto.randomUUID();
      const retry = () => buyer(path + "/payments", "POST", {}, key);
      const attempt = await retry();
      expect(attempt.status).toBe(201);
      expect(await (await retry()).json()).toEqual(await attempt.json());
      expect((await buyer(path + "/payments", "POST", {})).status).toBe(409);
      expect(await (await buyer(path)).json()).toMatchObject({ status: "pending_payment" });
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
      const { buyer, holdId, ticketTypeId, performanceId, shard } = await fixture(db, (request) =>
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
      const bindings: ApiBindings = {
        ...env,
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
      await env.PAYMENT_EVENTS.send({ eventId });
      await expect.poll(async () => (await shard.report()).occupied, { timeout: 8000, interval: 300 }).toBe(0);
      expect(await db.select().from(tickets).where(eq(tickets.performanceId, performanceId))).toHaveLength(2);
    });
  },
  15000,
);
