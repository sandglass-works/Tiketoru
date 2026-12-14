import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { queueSettings } from "../db/catalog.ts";
import { currentMember, tokenHash } from "../db/member-auth.ts";
import {
  ADMISSION_SECONDS,
  compareRank,
  OPEN_BEFORE_MS,
  shardIndex,
  shardName,
  SNAPSHOT_MAX_AGE,
  uniform,
  waitEstimate,
  type Snapshot,
} from "../domain/queue.ts";
import { now } from "../lib/time.ts";
import { admissionCookie, issueAdmission, readTicket, signingKid, signTicket, ticketCookie } from "./admission.ts";
import { ApiError, database, type ApiEnv } from "./api.ts";
import { COOKIE_ATTRIBUTES, memberLimit, SESSION_COOKIE } from "./member.ts";
import { memberRpc } from "./member-create.ts";
import { isOverloaded } from "./failure-log.ts";
import { verifyTurnstile } from "./turnstile.ts";

const path = "/performances/:performanceId/queue";
const joinSchema = z.strictObject({ turnstileToken: z.string().min(1).max(2048) });
const entrySchema = z.object({
  ticket: z.uuid(),
  performance: z.uuid(),
  score: z.number(),
  joined: z.int(),
  ends: z.int(),
  shard: z.int(),
});
function performanceId(c: Context<ApiEnv>) {
  const id = z.uuid().toLowerCase().safeParse(c.req.param("performanceId"));
  if (!id.success) throw new ApiError("invalid_input");
  return id.data;
}
function runtime(c: Context<ApiEnv>) {
  if (!c.env.queueRuntime) throw new ApiError("unavailable");
  return c.env.queueRuntime;
}

function unavailable(error: unknown): never {
  if (isOverloaded(error)) throw error;
  throw new ApiError("unavailable");
}

async function join(c: Context<ApiEnv>, input: z.infer<typeof joinSchema>, key: string, retrying: boolean) {
  const performance = performanceId(c);
  const member = c.get("member").id;
  const shard = await shardIndex(member);
  const stub = runtime(c).shard(shardName(performance, shard));
  if (retrying) {
    const saved = await stub.joined(member, key).catch(unavailable);
    if (saved) return c.json({ ...saved, performance, shard }, 201);
  }
  const settings = await database(c, (db) => queueSettings(db, performance));
  if (!settings) throw new ApiError("not_found");
  const time = now().getTime();
  if (settings.status === "closed" || time >= settings.ends || time < settings.starts - OPEN_BEFORE_MS)
    throw new ApiError("not_admitted");
  if (c.env.QUEUE_TURNSTILE_ACTION === undefined) throw new ApiError("unavailable");
  await verifyTurnstile(c.env, input.turnstileToken, c.env.QUEUE_TURNSTILE_ACTION, key);
  const entry = await stub.join(settings, member, key).catch(unavailable);
  return c.json({ ...entry, performance, shard }, 201);
}

async function sendTicket(c: Context<ApiEnv>, response: Response) {
  const entry = entrySchema.parse(await response.json());
  const signed = await signTicket(
    c.env,
    c.get("member").id,
    tokenHash(c.get("sessionToken")),
    c.get("sessionExpires"),
    entry,
  );
  setCookie(c, ticketCookie(entry.performance), signed, { ...COOKIE_ATTRIBUTES, expires: new Date(entry.ends) });
  return c.body(null, 201);
}

// 同じ isolate 内で同時に来たキャッシュミスには、読み取った値だけを渡す。
const refreshing = new Map<string, { since: number; result: Promise<Snapshot | null> }>();
async function snapshot(c: Context<ApiEnv>, performance: string) {
  const service = runtime(c);
  const key = new URL("/api/performances/" + performance + "/queue/frontier", c.req.url).href;
  const cache = await service.cache();
  const cached = await cache.match(key);
  if (cached) return (await cached.json()) as Snapshot;
  const colo = service.colo;
  const slot = key + "@" + colo;
  const since = now().getTime();
  const pending = refreshing.get(slot);
  if (pending && since - pending.since < 1000) return pending.result;
  const result = (async () => {
    const shard = await shardIndex(colo);
    const fresh = await service.shard(shardName(performance, shard)).snapshot();
    if (fresh) await cache.put(key, Response.json(fresh, { headers: { "Cache-Control": "public, max-age=1" } }));
    return fresh;
  })();
  refreshing.set(slot, { since, result });
  try {
    return await result;
  } finally {
    if (refreshing.get(slot)?.result === result) refreshing.delete(slot);
  }
}

export const queue = new Hono<ApiEnv>()
  .post(path, ...memberRpc("shop", joinSchema, join, sendTicket))
  .get(path, async (c) => {
    c.header("Cache-Control", "private, no-store");
    const performance = performanceId(c);
    const login = getCookie(c, SESSION_COOKIE);
    if (!login) throw new ApiError("unauthenticated");
    const ticket = await readTicket(c.env, getCookie(c, ticketCookie(performance)), tokenHash(login), performance);
    await memberLimit(c, ticket.sub);
    if (ticket.exp * 1000 <= now().getTime()) return c.json({ state: "closed" as const });
    const view = await snapshot(c, performance).catch(unavailable);
    if (view?.state === "closed") return c.json({ state: view.state });
    if (!view || now().getTime() - view.at > SNAPSHOT_MAX_AGE) throw new ApiError("unavailable");
    const estimate = waitEstimate(view, ticket.score, uniform());
    if (
      view.state !== "waiting" ||
      !view.frontier ||
      compareRank({ score: ticket.score, ticket: ticket.jti }, view.frontier) > 0
    )
      return c.json({ state: view.state, ...estimate });
    const member = await database(c, (db) => currentMember(db, login));
    if (member?.id !== ticket.sub) throw new ApiError("unauthenticated");
    const result = await runtime(c)
      .shard(shardName(performance, ticket.shard))
      .admit(member.id, ticket.jti, signingKid(c.env))
      .catch(unavailable);
    if (result.state === "expired") throw new ApiError("not_admitted");
    if (result.state === "unavailable") throw new ApiError("unavailable");
    if (result.state === "admitted") {
      const signed = await issueAdmission(c.env, member.id, performance, ticket.shard, result);
      setCookie(c, admissionCookie(performance), signed, {
        ...COOKIE_ATTRIBUTES,
        expires: new Date((result.issued + ADMISSION_SECONDS) * 1000),
      });
    }
    return c.json({ state: result.state, ...estimate });
  });
