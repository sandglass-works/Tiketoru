import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { expect, inject, it, vi } from "vitest";
import { trialSale } from "../../scripts/load/fixture.ts";
import { enter, member } from "../../tests/workers/shopping.ts";
import { placeOrder } from "../../tests/workers/orders.ts";
import { staffCaller } from "../../tests/workers/staff.ts";
import { withDatabase } from "../db/connection.ts";
import { orderState } from "../../scripts/ops/drill.ts";
import { recordEvent } from "../db/payment-events.ts";
import { now } from "../lib/time.ts";
import { compareSeatInventory } from "./compare-inventory.ts";
import { listLetters, replay, type OpsBindings } from "./ops-dlq.ts";
import ops from "./ops-entry.ts";

const queues = env.SETTLEMENT_QUEUES;
function rehearsal() {
  const saved = new Map<string, string>();
  const payments = vi.fn(async (_body: unknown) => {});
  const outbox = vi.fn(async (_body: unknown) => {});
  const staff = staffCaller();
  const config: OpsBindings = {
    ...staff.bindings,
    MOCK_PAYMENT_OPTIONS: JSON.stringify({ notificationLoss: 1 }),
    OPS_TARGET: { port: 5200, mode: "development", queues },
    OPS_DLQ: {
      async put(key, value) {
        saved.set(key, value);
      },
      async get(key) {
        return saved.get(key) ?? null;
      },
      async delete(key) {
        saved.delete(key);
      },
      async list({ prefix }) {
        return {
          list_complete: true,
          keys: [...saved.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })),
        };
      },
    },
    PAYMENT_EVENTS: { send: payments },
    OUTBOX_QUEUE: { send: outbox },
  };
  const origin = "http://localhost:5200";
  const send = (request: Request) => ops.fetch(request, config, createExecutionContext());
  function command(path: string, body?: unknown, authorization = staff.authorization) {
    return send(
      new Request(origin + "/api/ops/" + path, {
        headers: { Origin: origin, Authorization: authorization, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      }),
    );
  }
  async function deliver(queue: string, body: unknown, id = "first", attempts = 1) {
    const batch = createMessageBatch(queue, [{ id, body, timestamp: now(), attempts }]);
    const ctx = createExecutionContext();
    await ops.queue(batch, config, ctx);
    return getQueueResult(batch, ctx);
  }
  return { config, payments, outbox, saved, send, command, deliver };
}

it("退避前には ack せず、宛先違い・形式違い・再投入失敗では消さない", async () => {
  const { config, deliver, saved, payments, outbox, command } = rehearsal();
  expect((await command("target", undefined, "")).status).toBe(200);
  expect((await command("dlq", undefined, "")).status).toBe(401);
  expect((await command("reconcile", {})).status).toBe(202);
  expect(payments).toHaveBeenCalledWith({ operation: "reconcile" });
  const body = { outboxId: crypto.randomUUID() };
  const dlq = queues.outbox + "-dlq";
  const ref = { queue: "outbox", id: "first" } as const;
  await expect(deliver("other-dlq", body)).rejects.toThrow();
  vi.spyOn(config.OPS_DLQ, "put").mockRejectedValueOnce(new Error("保存失敗"));
  await expect(deliver(dlq, body)).rejects.toThrow("保存失敗");
  expect(saved.size).toBe(0);
  expect((await deliver(dlq, body)).explicitAcks).toEqual(["first"]);
  expect(await listLetters(config)).toEqual([ref]);
  await expect(replay({ ...config, SETTLEMENT_QUEUES: { ...queues, outbox: queues.payments } }, ref)).rejects.toThrow();
  expect(outbox).not.toHaveBeenCalled();
  outbox.mockRejectedValueOnce(new Error("再投入失敗"));
  await expect(replay(config, ref)).rejects.toThrow("再投入失敗");
  expect(await listLetters(config)).toEqual([ref]);
  await replay(config, ref);
  expect(outbox).toHaveBeenLastCalledWith(body);
  expect(saved.size).toBe(0);
  await expect(replay(config, ref)).rejects.toThrow("not_found");
  await deliver(dlq, { eventId: crypto.randomUUID() });
  await expect(replay(config, ref)).rejects.toThrow();
  expect(await listLetters(config)).toEqual([ref]);
  expect(payments).toHaveBeenCalledTimes(1);
});

it.skipIf(!inject("workerDatabaseUrl"))(
  "演習対象の決済通知を再試行し、DLQ から再投入後に同じ注文を一度だけ確定する",
  async () => {
    if (!env.HYPERDRIVE) throw new Error("実 DB が必要です");
    const connection = env.HYPERDRIVE.connectionString;
    await withDatabase(connection, async (db) => {
      const { send, command, deliver, payments } = rehearsal();
      const { performanceId, seatIds } = await trialSale(db, 1, inject("shoppingFixture").performanceId);
      const buyer = await member(db, send);
      await enter(buyer, performanceId);
      const base = "/performances/" + performanceId;
      expect((await buyer(base + "/shopping", "POST", {})).status).toBe(201);
      const hold = await buyer(base + "/holds", "POST", { seats: seatIds });
      const { holdId } = await hold.json<{ holdId: string }>();
      expect((await command("arm", { holdId })).status).toBe(204);
      const { paymentId, orderId } = await placeOrder(buyer, holdId);
      const eventId = await recordEvent(db, "mock", {
        paymentId,
        status: "succeeded",
        amountYen: 1000,
        providerPaymentId: "mock-" + paymentId,
        providerEventId: crypto.randomUUID(),
      });
      const body = { eventId };
      for (const attempt of [1, 2]) {
        const delivery = await deliver(queues.payments, body, "first", attempt);
        expect(delivery.retryMessages).toHaveLength(1);
      }
      await deliver(queues.payments + "-dlq", body);
      const ref = { queue: "payments", id: "first" };
      expect(await (await command("drill/" + holdId)).json()).toEqual(ref);
      expect(await orderState(connection, orderId)).toEqual({
        orderId,
        performance: performanceId,
        status: "pending_payment",
        tickets: 0,
      });
      const staff = staffCaller();
      expect((await staff.post(base + "/pause", { reason: "incident" })).status).toBe(204);
      expect(await (await staff.get(base + "/inventory")).json()).toMatchObject({ openOrders: 1, pauseApplied: true });
      expect((await staff.post(base + "/restore", { revision: 1 })).status).toBe(409);
      expect((await command("replay", ref)).status).toBe(202);
      expect(payments).toHaveBeenCalledWith(body);
      expect(await (await command("dlq")).json()).toEqual([]);
      for (const id of ["replayed", "duplicate"]) {
        expect((await deliver(queues.payments, body, id)).explicitAcks).toEqual([id]);
      }
      expect(await orderState(connection, orderId)).toEqual({
        orderId,
        performance: performanceId,
        status: "confirmed",
        tickets: 1,
      });
      expect(await compareSeatInventory(db, performanceId)).toEqual({
        onlyInventory: 0,
        onlyTickets: 0,
        differentOwner: 0,
      });
    });
  },
  20000,
);
