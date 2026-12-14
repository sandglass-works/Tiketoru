import { env, exports } from "cloudflare:workers";
import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  getQueueResult,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { eq, sql } from "drizzle-orm";
import { afterEach, expect, inject, it, vi } from "vitest";
import type { MetricBindings } from "../domain/metrics.ts";
import { createSale } from "../../tests/db/sale.ts";
import { inventoryName } from "../domain/inventory.ts";
import { orderFixture, placeOrder, sendRequest } from "../../tests/workers/orders.ts";
import { withDatabase } from "../db/connection.ts";
import { orders, tickets } from "../db/schema/sales.ts";
import { outbox, payments, refunds } from "../db/schema/settlement.ts";
import type { PaymentMessage } from "../domain/settlement.ts";
import { now } from "../lib/time.ts";
import entry from "./entry.ts";
import { paymentProvider } from "./payment-provider.ts";

afterEach(() => vi.restoreAllMocks());

function delivery(options: { outcome?: "processing"; loseResponse?: boolean } = {}) {
  const jobs: PaymentMessage[] = [],
    deliveries: { outboxId: string }[] = [];
  const writeDataPoint = vi.fn<NonNullable<MetricBindings["BUSINESS_METRICS"]>["writeDataPoint"]>();
  const bindings = {
    ...env,
    BUSINESS_METRICS: { writeDataPoint },
    MOCK_PAYMENT_OPTIONS: JSON.stringify({ notificationLoss: 1, ...options }),
    PAYMENT_EVENTS: { send: async (body: PaymentMessage) => jobs.push(body) },
    OUTBOX_QUEUE: { send: async (body: { outboxId: string }) => deliveries.push(body) },
  };
  async function deliver(queue: string, body: unknown) {
    // 実際の Queues と同じく、流量枠が戻ったら未 ack のメッセージを再配送する。
    await vi.waitFor(
      async () => {
        const ctx = createExecutionContext();
        const batch = createMessageBatch(queue, [{ id: "message", body, timestamp: now(), attempts: 1 }]);
        await entry.queue(batch, bindings, ctx);
        expect(await getQueueResult(batch, ctx)).toMatchObject({ explicitAcks: ["message"], retryMessages: [] });
      },
      { interval: 150, timeout: 4000 },
    );
  }
  const payment = (message: PaymentMessage) => deliver(env.SETTLEMENT_QUEUES.payments, message);
  async function scan() {
    const from = jobs.length;
    await payment({ operation: "reconcile" });
    for (let i = from; i < jobs.length; i++) {
      const job = jobs[i];
      if (job && "scan" in job) await payment(job);
    }
  }
  return {
    bindings,
    jobs,
    deliveries,
    scan,
    payment,
    readings: (metric: string) =>
      writeDataPoint.mock.calls.flatMap(([point]) => (point.blobs[0] === metric ? point.doubles : [])),
    notify: (id: string) => deliver(env.SETTLEMENT_QUEUES.outbox, { outboxId: id }),
  };
}

it.skipIf(!inject("workerDatabaseUrl")).each(["succeeded", "processing"] as const)(
  "通知を落とした %s の決済を定期・手動の照合から決着させ、入場枠を返す",
  async (outcome) => {
    if (!env.HYPERDRIVE) throw new Error("テスト用 DB が必要です");
    const queue = delivery(outcome === "processing" ? { outcome } : {});
    await withDatabase(env.HYPERDRIVE.connectionString, async (db) => {
      const { buyer, holdId, performanceId, shard } = await orderFixture(db, (req) => sendRequest(req, queue.bindings));
      const { orderId, paymentId } = await placeOrder(buyer, holdId);
      const path = "/orders/" + orderId;
      const setExpiry = (offset: number) =>
        db
          .update(orders)
          .set({ expiresAt: new Date(now().getTime() + offset) })
          .where(eq(orders.id, orderId));
      await setExpiry(90_000);
      await entry.scheduled(createScheduledController(), queue.bindings);
      expect(queue.jobs).toEqual([{ operation: "reconcile" }]);
      await queue.scan();
      expect(queue.jobs).toContainEqual({ orderId });
      const review = () => queue.payment({ orderId });
      await Promise.all([review(), review()]);
      if (outcome === "processing") {
        expect(await (await buyer(path)).json()).toMatchObject({ status: "pending_payment" });
        expect((await db.select().from(payments).where(eq(payments.id, paymentId)))[0]?.status).toBe("processing");
        await setExpiry(-1);
        // 取り消しは相手で完了し、応答だけを失う。次回は状態照会で完了を確認する。
        queue.bindings.MOCK_PAYMENT_OPTIONS = JSON.stringify({ notificationLoss: 1, loseResponse: true });
        await review();
        expect(await (await buyer(path)).json()).toMatchObject({ status: "reconciling" });
        await review();
      } else {
        expect(queue.jobs).toContainEqual({ paymentId });
        await queue.payment({ paymentId });
        await queue.payment({ paymentId });
      }
      expect(await (await buyer(path)).json()).toMatchObject({
        status: outcome === "processing" ? "expired" : "confirmed",
      });
      expect(await db.select().from(tickets).where(eq(tickets.performanceId, performanceId))).toHaveLength(
        outcome === "processing" ? 0 : 2,
      );
      expect((await shard.report()).occupied).toBe(0);
    });
  },
  20000,
);

it.skipIf(!inject("workerDatabaseUrl"))(
  "期限後の入金は発券せず、投入と返金応答を失っても全額を一度だけ返す",
  async () => {
    if (!env.HYPERDRIVE) throw new Error("テスト用 DB が必要です");
    await withDatabase(env.HYPERDRIVE.connectionString, async (db) => {
      const queue = delivery({ loseResponse: true });
      const { buyer, performanceId, holdId, ticketTypeId, shard } = await orderFixture(db, (req) =>
        sendRequest(req, { ...queue.bindings, MOCK_PAYMENT_OPTIONS: JSON.stringify({ unavailable: true }) }),
      );
      // 決済試行を保存したところで外部への作成が遅れた状態を作る。
      expect((await buyer("/orders", "POST", { holdId })).status).toBe(503);
      const [order] = await db.update(orders).set({ expiresAt: now() }).where(eq(orders.holdId, holdId)).returning();
      if (!order) throw new Error("期限を迎えた注文が必要です");
      const [attempt] = await db.select().from(payments).where(eq(payments.orderId, order.id));
      if (!attempt) throw new Error("作成待ちの決済試行が必要です");
      const input = { paymentId: attempt.id, amountYen: attempt.amountYen };
      const { paymentId } = input;
      const pool = exports.StockPool.getByName(inventoryName(performanceId, ticketTypeId, 0));
      await runInDurableObject(pool, (_instance, state) => {
        state.storage.sql.exec("UPDATE holds SET expiresAt=0 WHERE holdId=?", holdId);
      });
      const ctx = createExecutionContext();
      const provider = paymentProvider(queue.bindings, ctx);
      expect(await provider.create(input)).toMatchObject({ kind: "unknown" });
      await queue.payment({ orderId: order.id });
      await queue.payment({ orderId: order.id });
      expect(queue.jobs).toContainEqual({ paymentId });
      await queue.payment({ paymentId });
      // 確定後に投入が失われた outbox 行を、手動実行からも回収できる。
      queue.deliveries.length = 0;
      await queue.scan();
      const [request] = await db.select().from(refunds).where(eq(refunds.paymentId, paymentId));
      if (!request) throw new Error("返金依頼が必要です");
      const [row] = await db
        .select()
        .from(outbox)
        .where(sql`${outbox.payload}->>'refundId' = ${request.id}`);
      if (!row) throw new Error("返金の outbox 行が必要です");
      expect(queue.deliveries).toContainEqual({ outboxId: row.id });
      expect(queue.readings("refunded")).toEqual([]);
      await Promise.all([queue.notify(row.id), queue.notify(row.id)]);
      await queue.notify(row.id);
      expect(queue.readings("refunded")).toEqual([1]);
      await vi.waitFor(
        async () => expect(await provider.status(paymentId, request.id)).toMatchObject({ ...input, kind: "refund" }),
        { interval: 150 },
      );
      await waitOnExecutionContext(ctx);
      expect((await db.select().from(orders).where(eq(orders.id, order.id)))[0]?.status).toBe("refunded");
      const returned = await db.select().from(refunds).where(eq(refunds.paymentId, paymentId));
      expect(returned).toMatchObject([{ providerRefundId: "mock-" + request.id }]);
      expect(returned[0]?.completedAt).toBeInstanceOf(Date);
      expect((await db.select().from(outbox).where(eq(outbox.id, row.id)))[0]?.sentAt).toBeInstanceOf(Date);
      expect(await db.select().from(tickets).where(eq(tickets.performanceId, performanceId))).toHaveLength(0);
      expect((await shard.report()).occupied).toBe(0);
      expect((await pool.counts()).sold).toBe(0);
    });
  },
  20000,
);

it.skipIf(!inject("workerDatabaseUrl"))("照合の再配送でも期限を5分超過した未決着注文の実数を返す", async () => {
  if (!env.HYPERDRIVE) throw new Error("テスト用 DB が必要です");
  const queue = delivery();
  const sample = () => queue.payment({ operation: "reconcile" });
  await withDatabase(env.HYPERDRIVE.connectionString, async (db) => {
    const { orderId } = await createSale(db);
    const target = eq(orders.id, orderId);
    await db
      .update(orders)
      .set({ expiresAt: new Date(now().getTime() - 4 * 60_000) })
      .where(target);
    await sample();
    await db
      .update(orders)
      .set({ expiresAt: new Date(now().getTime() - 6 * 60_000) })
      .where(target);
    await sample();
    await db.update(orders).set({ status: "reconciling" }).where(target);
    await sample();
    await sample();
    await queue.payment({ orderId });
    await sample();
    expect(queue.readings("unresolved_orders")).toEqual([0, 1, 1, 1, 0]);
  });
});

it.skipIf(!inject("workerDatabaseUrl"))(
  "指定席の照合は再配送時もその日程の差分を数え直し、復元後は0件を記録する",
  async () => {
    if (!env.HYPERDRIVE) throw new Error("テスト用 DB が必要です");
    const queue = delivery();
    await withDatabase(env.HYPERDRIVE.connectionString, async (db) => {
      const sale = await createSale(db);
      const section = exports.SeatSection.getByName(inventoryName(sale.performanceId, sale.sectionId, 0));
      const sample = () => queue.payment({ performanceId: sale.performanceId });
      await section.restore([sale.seatId], [{ seatId: sale.seatId, holdId: sale.holdId, memberId: sale.userId }]);
      await sample();
      await sample();
      await section.restore([sale.seatId], []);
      await sample();
      expect(queue.readings("inventory_mismatches")).toEqual([1, 1, 0]);
    });
  },
);
