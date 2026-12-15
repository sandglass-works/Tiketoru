import { eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { audit } from "../db/audit.ts";
import type { Transaction } from "../db/connection.ts";
import { notification } from "../db/outbox.ts";
import { registerEvent, registerPerformance } from "../db/register-catalog.ts";
import { events } from "../db/schema/catalog.ts";
import { refundOrder, staffRequest, updateSale } from "../db/staff-operations.ts";
import { TICKET_KINDS } from "../domain/statuses.ts";
import { now } from "../lib/time.ts";
import { ApiError, database, jsonInput, type ApiEnv } from "./api.ts";
import { deliverOperation } from "./operation-delivery.ts";
import { fingerprint, requestKey, restore, storable } from "./request-key.ts";
import { id } from "./shopping.ts";
import { requireStaff } from "./staff-auth.ts";

const name = z.string().trim().min(1).max(200);
const date = z.iso.datetime({ offset: true }).transform((value) => new Date(value));
const positive = z.int().positive().max(2_147_483_647);
const performance = z
  .strictObject({
    venue: name,
    startsAt: date,
    saleStartsAt: date,
    saleEndsAt: date,
    perAccountLimit: positive,
    admissionPerSecond: positive,
    maxActiveShoppers: positive,
    ticketTypes: z
      .array(
        z.strictObject({ kind: z.enum(TICKET_KINDS), priceYen: z.int().min(0).max(2_147_483_647), capacity: positive }),
      )
      .min(1)
      .max(100),
  })
  .refine(
    (p) =>
      p.saleStartsAt < p.saleEndsAt &&
      p.saleEndsAt <= p.startsAt &&
      p.ticketTypes.reduce((total, t) => total + t.capacity, 0) <= 100_000 &&
      p.ticketTypes.every((t) => t.priceYen * Math.min(p.perAccountLimit, 100_000) <= 2_147_483_647),
  );
const pause = z.strictObject({ reason: z.enum(["incident", "performance_canceled"]) });
const refund = z.strictObject({ reason: z.enum(["performance_canceled", "purchase_canceled", "payment_error"]) });

type StaffResult = { response: Response; deliveryId?: string };
async function operate(
  c: Context<ApiEnv>,
  input: unknown,
  perform: (tx: Transaction, staffId: string) => Promise<StaffResult>,
  dispatch?: "sale" | "refund" | ((id: string) => Promise<boolean>),
) {
  const key = requestKey(c.req.header("Idempotency-Key"));
  const staffId = c.get("staffId");
  const result = await database(c, (db) =>
    staffRequest(db, staffId, key, fingerprint(new URL(c.req.url), input), async (tx) => {
      const { response, deliveryId } = await perform(tx, staffId);
      return { response: await storable(response), deliveryId };
    }),
  );
  if (!result) throw new ApiError("key_conflict");
  const deliveryId = result.deliveryId;
  if (deliveryId) {
    try {
      if (typeof dispatch === "function") {
        if (!(await dispatch(deliveryId))) throw new ApiError("sale_conflict");
      } else if (dispatch === "sale") {
        const row = await database(c, (db) => notification(db, deliveryId));
        if (row) {
          if (row.topic !== "sale-status") throw new Error("販売操作の配信記録が必要です");
          await deliverOperation(c.env, row);
        }
      } else {
        if (!c.env.OUTBOX_QUEUE) throw new ApiError("unavailable");
        await c.env.OUTBOX_QUEUE.send({ outboxId: deliveryId });
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError("unavailable");
    }
  }
  return restore(result.response);
}

function saleChange(c: Context<ApiEnv>, input: { reason?: string }, status: "paused" | "on_sale") {
  const performanceId = id(c.req.param("performanceId"));
  return operate(
    c,
    input,
    async (tx, staffId) => {
      const result = await updateSale(tx, performanceId, status, staffId, input.reason);
      if (typeof result === "string") throw new ApiError(result);
      return { response: c.body(null, 204), ...result };
    },
    "sale",
  );
}

export const staffApi = new Hono<ApiEnv>()
  .post("/events", requireStaff("registerPerformance"), jsonInput(z.strictObject({ name })), (c) => {
    const input = c.req.valid("json");
    return operate(c, input, async (tx, actorId) => {
      const eventId = await registerEvent(tx, input.name);
      if (!eventId) throw new Error("公演を登録できません");
      await audit(tx, { actorId, targetId: eventId, action: "registerEvent" });
      return { response: c.json({ eventId }, 201) };
    });
  })
  .post("/events/:eventId/performances", requireStaff("registerPerformance"), jsonInput(performance), (c) => {
    const input = c.req.valid("json"),
      eventId = id(c.req.param("eventId"));
    return operate(c, input, async (tx, actorId) => {
      if (input.saleEndsAt <= now()) throw new ApiError("invalid_input");
      if (!(await tx.select({ id: events.id }).from(events).where(eq(events.id, eventId))).length)
        throw new ApiError("not_found");
      const result = await registerPerformance(tx, eventId, input);
      await audit(tx, { actorId, targetId: result.performanceId, action: "registerPerformance" });
      return { response: c.json(result, 201) };
    });
  })
  .get("/performances/:performanceId/inventory", requireStaff("readInventory"), async (c) => {
    const performance = id(c.req.param("performanceId"));
    const inspect = c.env.inspectInventory;
    if (!inspect) throw new ApiError("unavailable");
    const report = await database(c, (db) => inspect(db, performance));
    if (!report) throw new ApiError("not_found");
    return c.json(report);
  })
  .post(
    "/performances/:performanceId/restore",
    requireStaff("restoreInventory"),
    jsonInput(z.strictObject({ revision: z.int().nonnegative() })),
    (c) => {
      const restoreSeats = c.env.restoreInventory;
      if (!restoreSeats) throw new ApiError("unavailable");
      const targetId = id(c.req.param("performanceId"));
      const input = c.req.valid("json");
      return operate(
        c,
        input,
        async (tx, actorId) => {
          const deliveryId = crypto.randomUUID();
          await audit(tx, { id: deliveryId, actorId, targetId, action: "restore_requested" });
          return { response: c.body(null, 204), deliveryId };
        },
        (deliveryId) => restoreSeats(targetId, input.revision, deliveryId),
      );
    },
  )
  .post("/performances/:performanceId/pause", requireStaff("pauseSales"), jsonInput(pause), (c) =>
    saleChange(c, c.req.valid("json"), "paused"),
  )
  .post("/performances/:performanceId/resume", requireStaff("resumeSales"), jsonInput(z.strictObject({})), (c) =>
    saleChange(c, c.req.valid("json"), "on_sale"),
  )
  .post("/orders/:orderId/refund", requireStaff("refundOrder"), jsonInput(refund), (c) => {
    const orderId = id(c.req.param("orderId")),
      input = c.req.valid("json");
    return operate(
      c,
      input,
      async (tx, staffId) => {
        const result = await refundOrder(tx, orderId, staffId, input.reason);
        if (typeof result === "string") throw new ApiError(result);
        return { response: c.json({ refundId: result.refundId }, 202), deliveryId: result.deliveryId };
      },
      "refund",
    );
  });
