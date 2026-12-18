import { exports } from "cloudflare:workers";
import { recoveryChecks } from "../durable/recovery.ts";
import { recoveryReport } from "../domain/recovery.ts";
import { compareSeatInventory } from "./compare-inventory.ts";
import type { ApiBindings } from "./api.ts";
import { paymentProvider } from "./payment-provider.ts";
import { consumeMessage } from "./settlement-queue.ts";
import { logFailure } from "./failure-log.ts";
import app from "./index.ts";

function runtime(env: ApiBindings, ctx: ExecutionContext): ApiBindings {
  return {
    ...env,
    paymentService: (name) => paymentProvider(env, ctx, exports, name),
    async inspectInventory(db, performance) {
      const state = await exports.QueueCoordinator.getByName(performance).saleState();
      const checks = await recoveryChecks(db, performance, state);
      if (!checks) return null;
      return recoveryReport.parse({ ...checks, ...(await compareSeatInventory(db, performance)) });
    },
    restoreInventory: (performance, revision, requestId) =>
      exports.QueueCoordinator.getByName(performance).restoreSeats(revision, requestId),
    async applySaleStatus(settings, status, revision) {
      const coordinator = exports.QueueCoordinator.getByName(settings.performance);
      await coordinator.initialize(settings);
      await coordinator.setStatus(status, revision);
    },
    shoppingRuntime: {
      shopper: (name) => exports.ShopperSession.getByName(name),
      cache: () => caches.open("seat-availability"),
    },
  };
}

export async function enqueueReview(env: ApiBindings) {
  if (!env.PAYMENT_EVENTS) throw new Error("照合を起動する決済キューが必要です");
  await env.PAYMENT_EVENTS.send({ operation: "reconcile" });
}

/** @public 本番の Worker が公開する入口と DO。 */
export default {
  // 戻り値は推論に任せない。cf は exports の型をこの入口を読む cloudflare.config.ts から作るため、TypeScript 7 では循環になる（#85）。
  fetch(request: Request, env: ApiBindings, ctx: ExecutionContext): Response | Promise<Response> {
    return app.fetch(
      request,
      {
        ...runtime(env, ctx),
        queueRuntime: {
          colo: String(request.cf?.colo ?? "local"),
          shard: (name) => exports.QueueShard.getByName(name),
          cache: () => caches.open("queue-frontier"),
        },
      },
      ctx,
    );
  },
  async scheduled(_controller: ScheduledController, env: ApiBindings) {
    await enqueueReview(env);
  },
  async queue(batch: MessageBatch<unknown>, env: ApiBindings, ctx: ExecutionContext) {
    const bindings = runtime(env, ctx);
    for (const message of batch.messages) {
      try {
        await consumeMessage(bindings, batch.queue, message.body);
        message.ack();
      } catch (error) {
        const names = env.SETTLEMENT_QUEUES;
        const queue =
          batch.queue === names?.outbox ? "outbox" : batch.queue === names?.payments ? "payments" : "unknown";
        logFailure({ queue }, error);
        message.retry({ delaySeconds: Math.min(60, 2 ** message.attempts) });
      }
    }
  },
};
/** @public cf がクラスを名前空間に束縛する。 */
export { ProviderGate } from "../durable/provider-gate.ts";
/** @public cf が会員ごとの購入状態を束縛する。 */
export { ShopperSession } from "../durable/shopper-session.ts";
/** @public cf が指定席の区画を束縛する。 */
export { SeatSection } from "../durable/seat-section.ts";
/** @public cf が自由席の分割を束縛する。 */
export { StockPool } from "../durable/stock-pool.ts";

/** @public 待合室の区画。 */
export { QueueShard } from "../durable/queue-shard.ts";
/** @public 日程単位の集計。 */
export { QueueCoordinator } from "../durable/queue-coordinator.ts";
