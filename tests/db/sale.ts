import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Database } from "../../src/db/connection.ts";
import type { Client } from "pg";
import {
  events,
  performances,
  performanceSeats,
  seats,
  ticketTypes,
  venues,
  venueSections,
} from "../../src/db/schema/catalog.ts";
import { users } from "../../src/db/schema/members.ts";
import { orders, orderItems } from "../../src/db/schema/sales.ts";
import { now } from "../../src/lib/time.ts";

/** 他のテストが作った行と競合しない、公演・会員・指定席1席。 */
export async function sale(client: Client) {
  return createSale(drizzle(client));
}

export async function createSale(db: Database) {
  const userId = randomUUID(),
    eventId = randomUUID(),
    venueId = randomUUID(),
    sectionId = randomUUID();
  const performanceId = randomUUID(),
    seatId = randomUUID(),
    ticketTypeId = randomUUID(),
    orderId = randomUUID(),
    holdId = randomUUID();
  const instant = now();
  await db.insert(users).values({ id: userId, email: `${userId}@example.com` });
  await db.insert(events).values({ id: eventId, name: "公演" });
  await db.insert(venues).values({ id: venueId, name: "会場" });
  await db.insert(venueSections).values({ id: sectionId, venueId, name: "区画" });
  await db.insert(seats).values({ id: seatId, sectionId, name: "指定席" });
  await db.insert(performances).values({
    id: performanceId,
    eventId,
    venueId,
    startsAt: instant,
    saleStartsAt: instant,
    saleEndsAt: instant,
    status: "on_sale",
    perAccountLimit: 2,
    admissionPerSecond: 1,
    maxActiveShoppers: 1,
  });
  await db.insert(ticketTypes).values({ id: ticketTypeId, performanceId, kind: "reserved", priceYen: 1000 });
  await db.insert(performanceSeats).values({ performanceId, seatId, ticketTypeId });
  await db.insert(orders).values({
    id: orderId,
    holdId,
    userId,
    performanceId,
    status: "pending_payment",
    totalYen: 1000,
    expiresAt: instant,
  });
  async function newItem() {
    const id = randomUUID();
    await db.insert(orderItems).values({ id, orderId, seatId, ticketTypeId, priceYen: 1000 });
    return id;
  }
  return { userId, performanceId, sectionId, seatId, orderId, holdId, newItem };
}

/** 共有のサンプル日程の販売期間を使い、各テストだけが操作する販売中の自由席の日程を作る。 */
export async function generalSale(db: Database, sampleId: string, priceYen: number) {
  const [sample] = await db.select().from(performances).where(eq(performances.id, sampleId));
  if (!sample) throw new Error("投入済みの自由席の日程が必要です");
  const performanceId = crypto.randomUUID(),
    ticketTypeId = crypto.randomUUID();
  await db.insert(performances).values({ ...sample, id: performanceId, status: "on_sale", perAccountLimit: 3 });
  await db
    .insert(ticketTypes)
    .values({ id: ticketTypeId, performanceId, kind: "general", priceYen, sold: 0, quota: 3 });
  return { performanceId, ticketTypeId };
}
