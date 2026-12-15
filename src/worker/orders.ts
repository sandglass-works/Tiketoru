import { Hono, type Context } from "hono";
import { z } from "zod";
import { canRetryPayment, beginCancel, ownedOrder, preparePayment } from "../db/orders.ts";
import { markUncertain, observePayment, recordEvent } from "../db/payment-events.ts";
import { PAYMENT_PROVIDERS } from "../domain/statuses.ts";
import { isAllowed } from "../lib/collections.ts";
import { now } from "../lib/time.ts";
import { ApiError, database, problem, type ApiEnv } from "./api.ts";
import { requireMember } from "./member.ts";
import { restore } from "./request-key.ts";
import { memberRpc } from "./member-create.ts";
import { id, session } from "./shopping.ts";

const holdId = z
  .string()
  .toLowerCase()
  .refine((value) => {
    const parts = value.split(".");
    return parts.length === 2 && parts.every((part) => z.uuid().safeParse(part).success);
  });
function service(c: Context<ApiEnv>, name?: (typeof PAYMENT_PROVIDERS)[number]) {
  if (!c.env.paymentService) throw new ApiError("unavailable");
  return c.env.paymentService(name);
}
function orderId(c: Context<ApiEnv>) {
  return id(c.req.param("orderId"));
}

async function startPayment(c: Context<ApiEnv>, key: string, target: Parameters<typeof preparePayment>[4]) {
  const selected = service(c);
  const prepared = await database(c, (db) => preparePayment(db, c.get("member").id, key, selected.name, target));
  if (typeof prepared === "string") return problem(prepared);
  if ("saved" in prepared) return restore(prepared.saved);
  const { order, payment } = prepared;
  const response = { orderId: order.id, paymentId: payment.id, expiresAt: order.expiresAt.toISOString() };
  if (order.status !== "pending_payment" || !["created", "requires_action"].includes(payment.status))
    return c.json(response, 201);
  if (order.expiresAt <= now()) return problem("order_conflict");
  const provider = selected.name === payment.provider ? selected : service(c, payment.provider);
  const result = await provider.create({ paymentId: payment.id, amountYen: payment.amountYen });
  if (result.kind === "unknown") await database(c, (db) => markUncertain(db, payment.id));
  else if (result.kind !== "payment") throw new ApiError("unavailable");
  // 作成応答が成功でも、発券は署名済み通知または決済の照合が進める。
  return c.json(
    { ...response, ...(result.kind === "payment" && result.nextAction ? { nextAction: result.nextAction } : {}) },
    201,
  );
}

export const orderApi = new Hono<ApiEnv>()
  .post(
    "/orders",
    ...memberRpc("shop", z.strictObject({ holdId }), async (c, input, key) => {
      const member = c.get("member").id;
      const existing = await database(c, (db) => ownedOrder(db, member, input));
      if (existing) return startPayment(c, key, { orderId: existing.id, retry: false });
      const performanceId = id(input.holdId.split(".")[0]);
      const held = await session(c, performanceId).checkout(input.holdId);
      if (!held) return problem("not_found");
      return startPayment(c, key, { performanceId, held });
    }),
  )
  .get("/orders/:orderId", requireMember("shop"), async (c) => {
    const { order, retryable } = await database(c, async (db) => {
      const order = await ownedOrder(db, c.get("member").id, { id: orderId(c) });
      if (!order) throw new ApiError("not_found");
      return { order, retryable: await canRetryPayment(db, order) };
    });
    return c.json({
      canRetryPayment: retryable,
      orderId: order.id,
      status: order.status,
      totalYen: order.totalYen,
      expiresAt: order.expiresAt.toISOString(),
    });
  })
  .post(
    "/orders/:orderId/payments",
    ...memberRpc("shop", z.strictObject({}), (c, _input, key) =>
      startPayment(c, key, { orderId: orderId(c), retry: true }),
    ),
  )
  .post("/orders/:orderId/cancel", requireMember("shop"), async (c) => {
    const current = await database(c, (db) => beginCancel(db, orderId(c), c.get("member").id));
    if (!current) throw new ApiError("not_found");
    const { order, attempt } = current;
    if (!["pending_payment", "reconciling", "canceled"].includes(order.status)) throw new ApiError("order_conflict");
    if (attempt) {
      const result = await service(c, attempt.provider).cancel(attempt.id, attempt.amountYen);
      if (result.kind === "payment") {
        await database(c, (db) => observePayment(db, attempt.provider, result, true));
        if (result.status === "succeeded") {
          if (!c.env.PAYMENT_EVENTS) throw new ApiError("unavailable");
          await c.env.PAYMENT_EVENTS.send({ paymentId: attempt.id });
        }
      }
    }
    const latest = await database(c, (db) => ownedOrder(db, order.userId, { id: order.id }));
    if (latest?.status === "canceled") await session(c, order.performanceId).closeOrder(order.holdId);
    return c.body(null, 202);
  })
  .post("/webhooks/payments/:provider", async (c) => {
    const name = c.req.param("provider");
    if (!isAllowed(PAYMENT_PROVIDERS, name) || (name === "stripe" && !c.env.STRIPE_MODE))
      throw new ApiError("not_found");
    const provider = service(c, name);
    if (name !== provider.name) throw new ApiError("not_found");
    const event = await provider.verifyNotification(await c.req.text(), c.req.header(provider.signatureHeader) ?? null);
    if (event === "ignored") return c.body(null, 204);
    if (!event) throw new ApiError("forbidden");
    const eventId = await database(c, (db) => recordEvent(db, provider.name, event));
    if (!c.env.PAYMENT_EVENTS) throw new ApiError("unavailable");
    await c.env.PAYMENT_EVENTS.send({ eventId });
    return c.body(null, 204);
  });
