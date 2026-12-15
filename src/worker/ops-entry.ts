import { eq } from "drizzle-orm";
import { z } from "zod";
import { orders } from "../db/schema/sales.ts";
import { payments } from "../db/schema/settlement.ts";
import { readEvent } from "../db/payment-events.ts";
import { letter, paymentMessage } from "../domain/settlement.ts";
import { apiRouter, jsonInput, type ApiBindings } from "./api.ts";
import { databaseForDelivery } from "./operation-delivery.ts";
import { capture, listLetters, replay, type OpsBindings } from "./ops-dlq.ts";
import { requireStaff } from "./staff-auth.ts";
import entry, { enqueueReview } from "./entry.ts";

export * from "./mock-entry.ts";

function bindings(env: ApiBindings): OpsBindings {
  if (!("OPS_TARGET" in env && "OPS_DLQ" in env) || env.STAFF_AUTH_MODE !== "local" || env.PAYMENT_PROVIDER !== "mock")
    throw new Error("手元の演習専用です");
  const ops = env as OpsBindings;
  const { mode, queues } = ops.OPS_TARGET;
  if (
    mode !== "development" ||
    queues.payments !== env.SETTLEMENT_QUEUES?.payments ||
    queues.outbox !== env.SETTLEMENT_QUEUES.outbox
  )
    throw new Error("演習用のキューが必要です");
  return ops;
}

const arm = z.strictObject({ holdId: z.string().regex(/^[a-f0-9-]{36}\.[a-f0-9-]{36}$/) });
const ops = apiRouter()
  .get("/ops/target", (c) => c.json(bindings(c.env).OPS_TARGET))
  .use("/ops/*", requireStaff("runOperations"))
  .get("/ops/dlq", async (c) => c.json(await listLetters(bindings(c.env))))
  .post("/ops/replay", jsonInput(letter), async (c) => {
    await replay(bindings(c.env), c.req.valid("json"));
    return c.body(null, 202);
  })
  .post("/ops/reconcile", jsonInput(z.strictObject({})), async (c) => {
    await enqueueReview(c.env);
    return c.body(null, 202);
  })
  .get("/ops/drill/:holdId", async (c) => {
    const parsed = arm.safeParse({ holdId: c.req.param("holdId") });
    if (!parsed.success) return c.json(null, 400);
    const store = bindings(c.env).OPS_DLQ;
    const id = await store.get("fault/" + parsed.data.holdId);
    return c.json(id && id !== "1" && (await store.get("dlq/payments/" + id)) ? { queue: "payments", id } : null);
  })
  .post("/ops/arm", jsonInput(arm), async (c) => {
    await bindings(c.env).OPS_DLQ.put("fault/" + c.req.valid("json").holdId, "1", { expirationTtl: 300 });
    return c.body(null, 204);
  });

// 障害は演習で指定した仮押さえの、最初の配送（同一メッセージの再試行を含む）だけに限る。
async function failDelivery(env: OpsBindings, message: Message<unknown>) {
  const parsed = paymentMessage.safeParse(message.body);
  if (!parsed.success || !("eventId" in parsed.data)) return false;
  const { eventId } = parsed.data;
  const hold = await databaseForDelivery(env, async (db) => {
    const { event } = await readEvent(db, eventId);
    const [row] = await db
      .select({ id: orders.holdId })
      .from(payments)
      .innerJoin(orders, eq(orders.id, payments.orderId))
      .where(eq(payments.id, event.paymentId));
    return row?.id;
  });
  if (!hold) return false;
  const key = "fault/" + hold;
  const fault = await env.OPS_DLQ.get(key);
  if (fault === "1") await env.OPS_DLQ.put(key, message.id, { expirationTtl: 300 });
  return fault === "1" || fault === message.id;
}

/** @public 開発用の演習でのみ選択される入口。 */
export default {
  ...entry,
  async queue(batch: MessageBatch<unknown>, env: OpsBindings, ctx: ExecutionContext) {
    const local = bindings(env);
    if (batch.queue.endsWith("-dlq")) return capture(local, batch);
    const first = batch.messages[0];
    if (batch.queue === local.OPS_TARGET.queues.payments && first && (await failDelivery(local, first))) {
      // 演習の通常キューは1件ずつ配送する。実際の消費者で DB に接続できない状況を作る。
      if (batch.messages.length !== 1) throw new Error("演習は1件ずつ配送してください");
      return entry.queue(batch, { ...env, HYPERDRIVE: undefined }, ctx);
    }
    return entry.queue(batch, env, ctx);
  },
  fetch(request: Request, env: OpsBindings, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/ops/")) {
      if (!["localhost", "127.0.0.1"].includes(url.hostname) || Number(url.port) !== bindings(env).OPS_TARGET.port)
        return new Response(null, { status: 403 });
      return ops.fetch(request, env, ctx);
    }
    if (!["localhost", "127.0.0.1"].includes(url.hostname)) return entry.fetch(request, env, ctx);
    return entry.fetch(
      request,
      { ...env, siteverify: async () => Response.json({ success: true, hostname: env.TURNSTILE_HOSTNAME }) },
      ctx,
    );
  },
};
