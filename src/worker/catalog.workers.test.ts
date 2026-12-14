import { env } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";
import { z } from "zod";
import type {} from "../../tests/db/worker-context.ts";
import { withDatabase } from "../db/connection.ts";
import { events, performances } from "../db/schema/catalog.ts";
import app from "./index.ts";
import { SESSION_COOKIE } from "./member.ts";

function get(path: string, headers?: Record<string, string>) {
  return app.request("https://example.com/api/" + path, { headers }, env);
}

async function publicBody(path: string) {
  const response = await get(path);
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("public, max-age=0, s-maxage=30");
  expect(response.headers.get("Set-Cookie")).toBeNull();
  const body: unknown = await response.json();
  const withCookie = await get(path, { Cookie: `${SESSION_COOKIE}=dummy` });
  expect(withCookie.status).toBe(200);
  expect(withCookie.headers.get("Cache-Control")).toBe(response.headers.get("Cache-Control"));
  expect(await withCookie.json()).toEqual(body);
  return body;
}

async function expectProblem(path: string, status: 400 | 404) {
  const response = await get(path);
  expect(response.status).toBe(status);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(response.headers.get("Content-Type")).toContain("application/problem+json");
  expect(await response.json()).toMatchObject({ status, code: status === 400 ? "invalid_input" : "not_found" });
}

it("公演・日程 ID の形式不正は DB へ行く前に400にする", async () => {
  await expectProblem("events/bad-id", 400);
  await expectProblem("performances/bad-id", 400);
});

const event = z.strictObject({ id: z.uuid(), name: z.string() });
const listingSchema = z.array(event);
const schedule = z.strictObject({
  id: z.uuid(),
  startsAt: z.iso.datetime(),
  saleStartsAt: z.iso.datetime(),
  saleEndsAt: z.iso.datetime(),
  status: z.string(),
});

const eventDetail = event.extend({ performances: z.array(schedule) });
const performanceDetail = schedule.extend({
  eventId: z.uuid(),
  perAccountLimit: z.number(),
  venue: event,
  ticketTypes: z.array(z.strictObject({ id: z.uuid(), kind: z.string(), priceYen: z.number() })),
});

describe.skipIf(!inject("workerDatabaseUrl"))("投入済みの公演を実 DB から読む", () => {
  it("一覧から両公演の日程・会場・席種・価格へたどれる", async () => {
    const listing = listingSchema.parse(await publicBody("events"));
    for (const [kind, name, priceYen] of [
      ["reserved", "指定席のサンプル公演", 5000],
      ["general", "自由席のサンプル公演", 3000],
    ] as const) {
      const item = listing.find((row) => row.name === name);
      if (!item) throw new Error("投入した公演が一覧に必要");
      const detail = eventDetail.parse(await publicBody("events/" + item.id));
      expect(detail).toMatchObject({ ...item, performances: [{ status: "on_sale" }] });
      const date = detail.performances[0];
      if (!date) throw new Error("販売中の日程が必要");
      const performance = performanceDetail.parse(await publicBody("performances/" + date.id));
      expect(performance).toMatchObject({
        ...date,
        eventId: item.id,
        perAccountLimit: 4,
        venue: { name: "サンプル会場" },
        ticketTypes: [{ kind, priceYen }],
      });
    }
  });

  it("下書きだけの公演は404。公開日程が加わると公開分だけを日程順に返す", async () => {
    const eventId = crypto.randomUUID();
    if (!env.HYPERDRIVE) throw new Error("テスト用 DB の束縛が必要");
    const connection = env.HYPERDRIVE.connectionString;
    const draft = await withDatabase(connection, async (db) => {
      const [sample] = await db.select().from(performances).limit(1);
      if (!sample) throw new Error("サンプルの日程が必要");
      await db.insert(events).values({ id: eventId, name: "公開の確認" });
      const date = { ...sample, id: crypto.randomUUID(), eventId, status: "draft" } as const;
      await db.insert(performances).values(date);
      return date;
    });
    await expectProblem("events/" + eventId, 404);
    await expectProblem("performances/" + draft.id, 404);
    const before = listingSchema.parse(await publicBody("events"));
    expect(before.some((e) => e.id === eventId)).toBe(false);

    const states = ["scheduled", "on_sale", "paused", "closed"] as const;
    const dates = states.map((status, i) => ({
      ...draft,
      id: crypto.randomUUID(),
      status,
      startsAt: new Date(Date.UTC(2030, 0, i + 1)),
    }));
    await withDatabase(connection, (db) => db.insert(performances).values(dates.toReversed()));
    const after = listingSchema.parse(await publicBody("events"));
    expect(after.filter((e) => e.id === eventId)).toHaveLength(1);
    const detail = eventDetail.parse(await publicBody("events/" + eventId));
    expect(detail.performances.map((p) => p.id)).toEqual(dates.map((p) => p.id));
    for (const date of dates)
      expect(await publicBody("performances/" + date.id)).toMatchObject({ status: date.status, ticketTypes: [] });

    await expectProblem("events/" + crypto.randomUUID(), 404);
    await expectProblem("performances/" + crypto.randomUUID(), 404);
  });
});
