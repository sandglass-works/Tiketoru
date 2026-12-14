import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { expect, inject, it } from "vitest";
import { z } from "zod";
import type {} from "../../tests/db/worker-context.ts";
import { withDatabase, type Database } from "../db/connection.ts";
import { issueCode, exchangeCode } from "../db/member-auth.ts";
import { events, performances, ticketTypes } from "../db/schema/catalog.ts";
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
  const signed = await issueAdmission(config(key), member, performance, 1);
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

async function member(db: Database) {
  const email = crypto.randomUUID() + "@example.com",
    secret = crypto.randomUUID();
  const code = await issueCode(db, email, secret);
  if (!code) throw new Error("ログインコードが必要です");
  const logged = await exchangeCode(db, email, code, secret);
  if (!logged) throw new Error("ログインが必要です");
  let cookie = SESSION_COOKIE + "=" + logged.token;
  return async (path: string, method = "GET", body?: unknown, key: string = crypto.randomUUID()) => {
    const origin = "https://example.com";
    const res = await exports.default.fetch(origin + "/api" + path, {
      method,
      headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/json", "Idempotency-Key": key },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const pair = res.headers.get("Set-Cookie")?.split(";")[0];
    if (pair) cookie += "; " + pair;
    return res;
  };
}

it.skipIf(!inject("workerDatabaseUrl"))(
  "投入済みの指定席を入場後に仮押さえし、競合・再送・期限切れ・本人の解放を API で確かめる",
  async () => {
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
        expect((await visit(base + "/test-admission", "POST", {})).status).toBe(204);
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
    if (!env.HYPERDRIVE) throw new Error("テスト用 DB の束縛が必要です");
    await withDatabase(env.HYPERDRIVE.connectionString, async (db) => {
      const [sample] = await db
        .select()
        .from(performances)
        .where(eq(performances.eventId, "00000000-0000-4000-8000-000000000002"));
      if (!sample) throw new Error("自由席の日程が必要です");
      const eventId = crypto.randomUUID(),
        performanceId = crypto.randomUUID(),
        ticketTypeId = crypto.randomUUID();
      await db.insert(events).values({ id: eventId, name: "自由席の購入上限の確認" });
      await db.insert(performances).values({ ...sample, eventId, id: performanceId, perAccountLimit: 3 });
      await db
        .insert(ticketTypes)
        .values({ id: ticketTypeId, performanceId, kind: "general", priceYen: 3500, sold: 0, quota: 3 });
      const base = "/performances/" + performanceId;
      const buyer = await member(db),
        waiting = await member(db);
      for (const call of [buyer, waiting]) expect((await call(base + "/test-admission", "POST", {})).status).toBe(204);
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
