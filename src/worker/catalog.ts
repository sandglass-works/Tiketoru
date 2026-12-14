import { Hono } from "hono";
import { z } from "zod";
import { listEvents, readEvent, readPerformance } from "../db/catalog.ts";
import { ApiError, database, type ApiEnv } from "./api.ts";

const cache = { "Cache-Control": "public, max-age=0, s-maxage=30" };
const uuid = z.uuid();

function catalogId(raw: string) {
  const parsed = uuid.safeParse(raw);
  if (!parsed.success) throw new ApiError("invalid_input");
  return parsed.data;
}

export const catalog = new Hono<ApiEnv>()
  .get("/events", async (c) => c.json(await database(c, listEvents), 200, cache))
  .get("/events/:eventId", async (c) => {
    const id = catalogId(c.req.param("eventId"));
    const event = await database(c, (db) => readEvent(db, id));
    if (!event) throw new ApiError("not_found");
    return c.json(event, 200, cache);
  })
  .get("/performances/:performanceId", async (c) => {
    const id = catalogId(c.req.param("performanceId"));
    const performance = await database(c, (db) => readPerformance(db, id));
    if (!performance) throw new ApiError("not_found");
    return c.json(performance, 200, cache);
  });
