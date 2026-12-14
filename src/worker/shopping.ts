import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { readPerformance } from "../db/catalog.ts";
import { generalTypes, purchaseCount, seatBlocks, sectionSizes } from "../db/shopping.ts";
import type { Database } from "../db/connection.ts";
import type { Selection, SeatBlock, HoldOutcome } from "../domain/shopping.ts";
import { now } from "../lib/time.ts";
import { admissionCookie, ADMISSION_SECONDS, issueAdmission, readAdmission } from "./admission.ts";
import { ApiError, database, problem, type ApiEnv } from "./api.ts";
import { COOKIE_ATTRIBUTES, requireMember } from "./member.ts";
import { memberRpc } from "./member-create.ts";

const base = "/performances/:performanceId";
const uuid = z.uuid().toLowerCase();
const requestSchema = z.union([
  z.strictObject({
    seats: z
      .array(uuid)
      .min(1)
      .refine((ids) => new Set(ids).size === ids.length),
  }),
  z.strictObject({ ticketTypeId: uuid, quantity: z.int().positive() }),
]);
function id(raw: string | undefined) {
  const parsed = uuid.safeParse(raw);
  if (!parsed.success) throw new ApiError("invalid_input");
  return parsed.data;
}
function runtime(c: Context<ApiEnv>) {
  if (!c.env.shoppingRuntime) throw new ApiError("unavailable");
  return c.env.shoppingRuntime;
}
function session(c: Context<ApiEnv>, performanceId: string) {
  return runtime(c).shopper(JSON.stringify([performanceId, c.get("member").id]));
}

async function sale(c: Context<ApiEnv>, performanceId: string) {
  const date = await database(c, (db) => readPerformance(db, performanceId));
  if (!date) throw new ApiError("not_found");
  const time = now();
  if ((date.status !== "on_sale" && date.status !== "paused") || time < date.saleStartsAt || time >= date.saleEndsAt)
    throw new ApiError("not_admitted");
  return date;
}

async function active(c: Context<ApiEnv>, performanceId: string) {
  const stub = session(c, performanceId);
  if (!(await stub.visit())) throw new ApiError("not_admitted");
  await sale(c, performanceId);
  return stub;
}

async function select(
  db: Database,
  performanceId: string,
  input: z.infer<typeof requestSchema>,
): Promise<{ selection: Selection; initial: SeatBlock[] }> {
  if ("seats" in input) {
    const { initial, blocks, items } = await seatBlocks(db, performanceId, { selection: input.seats });
    if (items.length !== input.seats.length) throw new ApiError("invalid_input");
    return { initial, selection: { kind: "reserved", blocks, items } };
  }
  const type = (await generalTypes(db, performanceId)).find((t) => t.ticketTypeId === input.ticketTypeId);
  if (!type || type.quota === null) throw new ApiError("invalid_input");
  return {
    initial: [],
    selection: { kind: "general", performanceId, ...input, quota: type.quota, priceYen: type.priceYen },
  };
}

function holdResponse(c: Context<ApiEnv>, result: HoldOutcome) {
  if (result.code === "seat_taken")
    return problem(result.code, { unavailableSeats: result.unavailableSeats, availableSeats: result.availableSeats });
  if (result.code !== "held") return problem(result.code);
  return c.json(
    { holdId: result.holdId, expiresAt: result.expiresAt, items: result.items, totalYen: result.totalYen },
    201,
  );
}

export const shopping = new Hono<ApiEnv>()
  .post(
    `${base}/test-admission`,
    async (c, next) => {
      if (c.env.LOCAL_ADMISSION !== "enabled") throw new ApiError("not_found");
      return next();
    },
    requireMember("shop"),
    async (c) => {
      const performanceId = id(c.req.param("performanceId"));
      await sale(c, performanceId);
      const token = await issueAdmission(c.env, c.get("member").id, performanceId, 0);
      setCookie(c, admissionCookie(performanceId), token, { ...COOKIE_ATTRIBUTES, maxAge: ADMISSION_SECONDS });
      return c.body(null, 204);
    },
  )
  .post(
    `${base}/shopping`,
    ...memberRpc("shop", z.strictObject({}), async (c, _input, key) => {
      const performanceId = id(c.req.param("performanceId"));
      const stub = session(c, performanceId);
      const saved = await stub.started(key);
      if (saved) return c.json({ expiresAt: saved }, 201);
      const token = await readAdmission(
        c.env,
        getCookie(c, admissionCookie(performanceId)),
        c.get("member").id,
        performanceId,
      );
      const date = await sale(c, performanceId);
      const result = await stub.start(key, token, date.status === "paused");
      if (result.code !== "started") throw new ApiError(result.code);
      return c.json({ expiresAt: result.expiresAt }, 201);
    }),
  )
  .get(`${base}/sections`, requireMember("shop"), async (c) => {
    const performanceId = id(c.req.param("performanceId"));
    const shopper = await active(c, performanceId);
    const groups = await database(c, async (db) => ({
      sections: await sectionSizes(db, performanceId),
      general: await generalTypes(db, performanceId),
    }));
    return c.json(await shopper.sections(performanceId, groups.sections, groups.general));
  })
  .get(`${base}/sections/:sectionId/seats`, requireMember("shop"), async (c) => {
    const performanceId = id(c.req.param("performanceId"));
    const sectionId = id(c.req.param("sectionId"));
    const shopper = await active(c, performanceId);
    const cache = await runtime(c).cache();
    const key = new URL("/api/performances/" + performanceId + "/sections/" + sectionId + "/seats", c.req.url).href;
    const cached = await cache.match(key);
    if (cached)
      return new Response(cached.body, {
        headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store" },
      });
    const { blocks } = await database(c, (db) => seatBlocks(db, performanceId, { sectionId }));
    if (!blocks.length) throw new ApiError("not_found");
    const body = { availableSeats: await shopper.seats(blocks) };
    await cache.put(key, Response.json(body, { headers: { "Cache-Control": "public, max-age=1" } }));
    return c.json(body);
  })
  .post(
    `${base}/holds`,
    ...memberRpc("shop", requestSchema, async (c, input, key) => {
      const performanceId = id(c.req.param("performanceId"));
      const shopper = session(c, performanceId);
      const prior = await shopper.prepareHold(key);
      if (prior) return holdResponse(c, prior);
      const date = await sale(c, performanceId);
      const member = c.get("member").id;
      const { target, count } = await database(c, async (db) => ({
        target: await select(db, performanceId, input),
        count: await purchaseCount(db, performanceId, member, date.perAccountLimit),
      }));
      const result = await shopper.hold(key, performanceId, member, target.selection, target.initial, count);
      return holdResponse(c, result);
    }),
  )
  .delete("/holds/:holdId", requireMember("shop"), async (c) => {
    const parts = c.req.param("holdId").split(".");
    if (parts.length !== 2) throw new ApiError("invalid_input");
    const performanceId = id(parts[0]);
    if (!(await session(c, performanceId).release(performanceId + "." + id(parts[1])))) throw new ApiError("not_found");
    return c.body(null, 204);
  });
