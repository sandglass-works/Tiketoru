import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Database } from "../../src/db/connection.ts";
import { issueCode, exchangeCode } from "../../src/db/member-auth.ts";
import {
  events,
  venues,
  venueSections,
  seats,
  performances,
  performanceSeats,
  ticketTypes,
} from "../../src/db/schema/catalog.ts";
import { now } from "../../src/lib/time.ts";

export async function trialMember(db: Database) {
  const email = randomUUID() + "@example.com",
    secret = randomUUID();
  const code = await issueCode(db, email, secret);
  if (!code) throw new Error("試験用のログインコードを発行できません");
  const logged = await exchangeCode(db, email, code, secret);
  if (!logged) throw new Error("試験用の会員を確認できません");
  return logged;
}

/** 毎回新しい日程・区画・在庫を作る。workers テストでは既存の公演を使い、公演一覧を変えない。 */
export function trialSale(db: Database, size: number, samplePerformance?: string, opensInMs = 0) {
  return db.transaction(async (tx) => {
    const performanceId = randomUUID(),
      sectionId = randomUUID(),
      reservedId = randomUUID(),
      generalId = randomUUID();
    let eventId: string, venueId: string;
    if (samplePerformance) {
      const [source] = await tx.select().from(performances).where(eq(performances.id, samplePerformance));
      if (!source) throw new Error("試験用の公演と会場が必要です");
      ({ eventId, venueId } = source);
    } else {
      eventId = randomUUID();
      venueId = randomUUID();
      await tx.insert(events).values({ id: eventId, name: "負荷試験の公演" });
      await tx.insert(venues).values({ id: venueId, name: "試験会場" });
    }
    const start = new Date(now().getTime() + opensInMs),
      end = new Date(start.getTime() + 60 * 60_000);
    await tx.insert(performances).values({
      id: performanceId,
      venueId,
      eventId,
      status: opensInMs > 0 ? "scheduled" : "on_sale",
      saleStartsAt: start,
      saleEndsAt: end,
      startsAt: end,
      perAccountLimit: 1,
      admissionPerSecond: size,
      maxActiveShoppers: size,
    });
    await tx.insert(venueSections).values({ id: sectionId, venueId, name: "試験区画" });
    await tx.insert(ticketTypes).values([
      { id: reservedId, performanceId, kind: "reserved", priceYen: 1000 },
      { id: generalId, performanceId, kind: "general", priceYen: 1000, quota: size, sold: 0 },
    ]);
    const seatIds = Array.from({ length: size }, () => randomUUID());
    await tx.insert(seats).values(seatIds.map((id, i) => ({ id, sectionId, name: String(i + 1), sortOrder: i })));
    await tx
      .insert(performanceSeats)
      .values(seatIds.map((seatId) => ({ seatId, performanceId, ticketTypeId: reservedId })));
    return { performanceId, sectionId, seatIds, generalId };
  });
}
