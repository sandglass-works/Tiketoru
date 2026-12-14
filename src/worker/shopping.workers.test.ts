import { idempotencyKeys } from "../db/schema/settlement.ts";
import { decodeJwt } from "jose";
import { compareRank } from "../domain/queue.ts";
import entry from "./entry.ts";
import { now } from "../lib/time.ts";
import { env, exports } from "cloudflare:workers";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { afterEach, expect, inject, it, vi } from "vitest";
import { z } from "zod";
import type {} from "../../tests/db/worker-context.ts";
import { withDatabase, type Database } from "../db/connection.ts";
import { issueCode, exchangeCode, revokeSession } from "../db/member-auth.ts";
import { performances, ticketTypes } from "../db/schema/catalog.ts";
import { inventoryName } from "../domain/inventory.ts";
import { issueAdmission, readAdmission } from "./admission.ts";
import { SESSION_COOKIE } from "./member.ts";

const receipt = z.object({
  holdId: z.string(),
  expiresAt: z.iso.datetime(),
  items: z.array(z.object({ seatId: z.string(), priceYen: z.number() })),
  totalYen: z.number(),
});

it("入場署名は会員・日程・用途と鍵に結び付き、新旧の検証鍵で受け付ける", async () => {
  const member = crypto.randomUUID(),
    performance = crypto.randomUUID();
  const key = { kid: "first", secret: crypto.randomUUID() },
    next = { kid: "next", secret: crypto.randomUUID() };
  const config = (...keys: (typeof key)[]) => ({ ...env, ADMISSION_KEYS: JSON.stringify(keys) });
  const signed = await issueAdmission(config(key), member, performance, 1, {
    kid: key.kid,
    issued: Math.floor(now().getTime() / 1000),
    jti: crypto.randomUUID(),
  });
  const verified = await readAdmission(config(next, key), signed, member, performance);
  expect(z.uuid().safeParse(verified.jti).success).toBe(true);
  for (const [token, m, p] of [
    [signed, member + "x", performance],
    [signed, member, performance + "x"],
    [signed + "!", member, performance],
  ] as const) {
    await expect(readAdmission(config(key), token, m, p)).rejects.toThrow("not_admitted");
  }
  await expect(readAdmission(config(next), signed, member, performance)).rejects.toThrow("not_admitted");
});

async function generalSample(db: Database) {
  const [sample] = await db
    .select()
    .from(performances)
    .where(eq(performances.id, inject("shoppingFixture").performanceId));
  if (!sample) throw new Error("自由席の日程が必要です");
  return sample;
}

async function member(db: Database) {
  const email = crypto.randomUUID() + "@example.com",
    secret = crypto.randomUUID();
  const code = await issueCode(db, email, secret);
  if (!code) throw new Error("ログインコードが必要です");
  const logged = await exchangeCode(db, email, code, secret);
  if (!logged) throw new Error("ログインが必要です");
  let cookie = SESSION_COOKIE + "=" + logged.token;
  const visit = async (path: string, method = "GET", body?: unknown, key: string = crypto.randomUUID()) => {
    const origin = "https://example.com";
    const res = await entry.fetch(
      new Request(origin + "/api" + path, {
        method,
        headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/json", "Idempotency-Key": key },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env,
      createExecutionContext(),
    );
    const pair = res.headers.get("Set-Cookie")?.split(";")[0];
    if (pair)
      cookie = [...cookie.split("; ").filter((value) => value.split("=")[0] !== pair.split("=")[0]), pair].join("; ");
    return res;
  };
  return Object.assign(visit, { id: logged.member.id, token: logged.token, cookie: () => cookie });
}

afterEach(() => vi.restoreAllMocks());
function siteverify() {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ success: true, hostname: "example.com" }));
}
async function tick(performance: string) {
  await runInDurableObject(exports.QueueCoordinator.getByName(performance), (instance) => instance.alarm());
}
async function enter(visit: Awaited<ReturnType<typeof member>>, performance: string) {
  const path = "/performances/" + performance + "/queue";
  expect((await visit(path, "POST", { turnstileToken: "dummy" })).status).toBe(201);
  await tick(performance);
  await vi.waitFor(async () => expect(await (await visit(path)).json()).toMatchObject({ state: "admitted" }), {
    timeout: 4500,
    interval: 250,
  });
}

it.skipIf(!inject("workerDatabaseUrl"))(
  "投入済みの指定席を入場後に仮押さえし、競合・再送・期限切れ・本人の解放を API で確かめる",
  async () => {
    siteverify();
    if (!env.HYPERDRIVE) throw new Error("テスト用 DB の束縛が必要です");
    await withDatabase(env.HYPERDRIVE.connectionString, async (db) => {
      const [date] = await db
        .select({ id: performances.id })
        .from(performances)
        .where(eq(performances.eventId, "00000000-0000-4000-8000-000000000001"));
      if (!date) throw new Error("指定席の日程が必要です");
      const base = "/performances/" + date.id,
        holds = base + "/holds";
      const first = await member(db),
        second = await member(db);
      for (const visit of [first, second]) {
        expect((await visit(base + "/sections")).status).toBe(401);
        await enter(visit, date.id);
        const key = crypto.randomUUID();
        const start = await visit(base + "/shopping", "POST", {}, key);
        expect(start.status).toBe(201);
        expect(await (await visit(base + "/shopping", "POST", {}, key)).json()).toEqual(await start.json());
        expect((await visit(base + "/shopping", "POST", {})).status).toBe(401);
      }
      const summary = await first(base + "/sections");
      expect(summary.status).toBe(200);
      const { sections } = z
        .object({ sections: z.array(z.object({ sectionId: z.uuid(), available: z.number() })).nonempty() })
        .parse(await summary.json());
      const section = sections[0];
      if (!section) throw new Error("区画が必要です");
      const path = base + "/sections/" + section.sectionId + "/seats";
      const snapshot = await first(path);
      expect(snapshot.headers.get("Cache-Control")).toBe("private, no-store");
      const seats = z.object({ availableSeats: z.array(z.uuid()) }).parse(await snapshot.json()).availableSeats;
      const seat = seats[0],
        other = seats[1];
      if (!seat || !other) throw new Error("空席が2席必要です");
      const key = crypto.randomUUID();
      const response = await first(holds, "POST", { seats: [seat] }, key);
      expect(response.status).toBe(201);
      const held = receipt.parse(await response.json());
      expect(held).toMatchObject({ items: [{ seatId: seat, priceYen: 5000 }], totalYen: 5000 });
      expect(receipt.parse(await (await first(holds, "POST", { seats: [seat] }, key)).json())).toEqual(held);
      expect((await first(holds, "POST", { seats: [other] }, key)).status).toBe(422);
      const conflict = await second(holds, "POST", { seats: [seat] });
      expect(conflict.status).toBe(409);
      const detail = z
        .object({
          code: z.literal("seat_taken"),
          unavailableSeats: z.array(z.uuid()),
          availableSeats: z.array(z.uuid()),
        })
        .parse(await conflict.json());
      expect(detail.unavailableSeats).toEqual([seat]);
      expect(detail.availableSeats).toContain(other);
      expect(detail.availableSeats).not.toContain(seat);
      expect((await second("/holds/" + held.holdId, "DELETE")).status).toBe(404);
      const inventory = exports.SeatSection.getByName(inventoryName(date.id, section.sectionId, 0));
      await runInDurableObject(inventory, (_, ctx) => {
        ctx.storage.sql.exec("UPDATE holds SET expiresAt=0 WHERE holdId=?", held.holdId);
      });
      const again = await second(holds, "POST", { seats: [seat] });
      expect(again.status).toBe(201);
      const next = receipt.parse(await again.json());
      for (let i = 0; i < 2; i++) expect((await second("/holds/" + next.holdId, "DELETE")).status).toBe(204);
    });
  },
);

it.skipIf(!inject("workerDatabaseUrl"))(
  "自由席の同時 POST は上限を守り、一時停止後も購入中の会員だけが続けられる",
  async () => {
    siteverify();
    if (!env.HYPERDRIVE) throw new Error("テスト用 DB の束縛が必要です");
    await withDatabase(env.HYPERDRIVE.connectionString, async (db) => {
      const { performanceId, ticketTypeId } = inject("shoppingFixture");
      const base = "/performances/" + performanceId;
      const buyer = await member(db),
        waiting = await member(db);
      for (const call of [buyer, waiting]) await enter(call, performanceId);
      expect((await buyer(base + "/shopping", "POST", {})).status).toBe(201);
      await db.update(performances).set({ status: "paused" }).where(eq(performances.id, performanceId));
      const paused = await waiting(base + "/shopping", "POST", {});
      expect(paused.status).toBe(503);
      expect(paused.headers.has("Retry-After")).toBe(true);
      expect(await paused.json()).toMatchObject({ code: "sale_paused" });
      const hold = (call: typeof buyer, quantity: number) => call(base + "/holds", "POST", { ticketTypeId, quantity });
      const results = await Promise.all([hold(buyer, 2), hold(buyer, 2)]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
      const denied = results.find((r) => r.status === 422);
      expect(await denied?.json()).toMatchObject({ code: "limit_exceeded" });
      expect(await (await buyer(base + "/sections")).json()).toMatchObject({
        general: [{ ticketTypeId, available: 1 }],
      });
      await db.update(performances).set({ status: "on_sale" }).where(eq(performances.id, performanceId));
      expect((await waiting(base + "/shopping", "POST", {})).status).toBe(201);
      const shortage = await hold(waiting, 2);
      expect(shortage.status).toBe(409);
      expect(await shortage.json()).toMatchObject({ code: "sold_out" });
      const last = await hold(waiting, 1);
      expect(last.status).toBe(201);
      expect(await last.json()).toMatchObject({ items: [{ ticketTypeId, priceYen: 3500 }], totalYen: 3500 });
    });
  },
);

it.skipIf(!inject("workerDatabaseUrl"))(
  "販売開始前の3会員を並べ、購入中の上限と返却、失効済みログインへの入場拒否を確認する",
  async () => {
    const verify = siteverify();
    if (!env.HYPERDRIVE) throw new Error("テスト用 DB が必要です");
    await withDatabase(env.HYPERDRIVE.connectionString, async (db) => {
      const sample = await generalSample(db);
      const performance = crypto.randomUUID(),
        ticketTypeId = crypto.randomUUID();
      const visitors = await Promise.all([member(db), member(db), member(db)]);
      await db.insert(performances).values({
        ...sample,
        id: performance,
        status: "scheduled",
        saleStartsAt: new Date(now().getTime() + 4500),
        admissionPerSecond: 1,
        maxActiveShoppers: 1,
      });
      await db
        .insert(ticketTypes)
        .values({ performanceId: performance, id: ticketTypeId, kind: "general", priceYen: 100, sold: 0, quota: 4 });
      const base = "/performances/" + performance,
        path = base + "/queue";
      function claims(cookie: string, name: string) {
        const part = cookie.split("; ").find((item) => item.startsWith("__Host-" + name + "-" + performance + "="));
        if (!part) throw new Error("対象の Cookie が必要です");
        return decodeJwt(part.slice(part.indexOf("=") + 1));
      }
      const joined = await Promise.all(
        visitors.map(async (visit) => {
          const key = crypto.randomUUID(),
            input = { turnstileToken: "dummy" };
          const response = await visit(path, "POST", input, key);
          expect(response.status).toBe(201);
          const payload = claims(visit.cookie(), "queue");
          if (visit === visitors[0]) {
            // 区画の参加だけが確定し、DB へ応答を書き戻す前に途切れた場合も同じ整理券になる。
            await db
              .update(idempotencyKeys)
              .set({ responseStatus: null, responseBody: null })
              .where(and(eq(idempotencyKeys.userId, visit.id), eq(idempotencyKeys.key, key)));
          }
          const replay = await visit(path, "POST", input, key);
          expect(replay.headers.get("Set-Cookie")).toBe(response.headers.get("Set-Cookie"));
          expect((await visit(path, "POST", { turnstileToken: "different" }, key)).status).toBe(422);
          return { visit, score: z.number().lt(1).parse(payload["score"]), ticket: z.uuid().parse(payload.jti) };
        }),
      );
      expect(verify).toHaveBeenCalledTimes(3);
      const [first, second, last] = joined.sort(compareRank);
      if (!first || !second || !last) throw new Error("3会員が必要です");

      const state = async (visit: typeof first.visit) =>
        z.object({ state: z.string() }).parse(await (await visit(path)).json()).state;
      const eventually = async (visit: typeof first.visit, expected: string) =>
        vi.waitFor(
          async () => {
            expect(await state(visit)).toBe(expected);
          },
          { timeout: 8500, interval: 1100 },
        );
      await eventually(first.visit, "before_sale");
      await eventually(first.visit, "admitted");
      expect(await state(second.visit)).toBe("waiting");
      expect((await first.visit(base + "/shopping", "POST", {})).status).toBe(201);
      const token = claims(first.visit.cookie(), "admission");
      const shopper = exports.ShopperSession.getByName(JSON.stringify([performance, first.visit.id]));
      expect(await state(second.visit)).toBe("waiting");
      if (!token.jti) throw new Error("購入が消費した jti が必要です");
      await shopper.finish(token.jti);
      await shopper.finish(token.jti);
      expect(await shopper.visit()).toBe(false);
      await eventually(second.visit, "admitted");
      expect((await second.visit(base + "/shopping", "POST", {})).status).toBe(201);
      const secondToken = claims(second.visit.cookie(), "admission");
      if (!secondToken.jti) throw new Error("次の購入の jti が必要です");
      await revokeSession(db, last.visit.token);
      expect(await state(last.visit)).toBe("waiting");
      await exports.ShopperSession.getByName(JSON.stringify([performance, second.visit.id])).finish(secondToken.jti);
      await vi.waitFor(
        async () => {
          const response = await last.visit(path);
          expect(response.status).toBe(401);
          expect(response.headers.has("Set-Cookie")).toBe(false);
        },
        { timeout: 8500, interval: 1100 },
      );
    });
  },
  30000,
);
