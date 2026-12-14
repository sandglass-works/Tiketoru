import { count, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect } from "vitest";
import { seedCatalog } from "../../scripts/db/seed-catalog.ts";
import { events, performanceSeats, seats, ticketTypes } from "../../src/db/schema/catalog.ts";
import { seatSections, stockPools } from "../../src/domain/inventory-layout.ts";
import { dbTest } from "./fixture.ts";
import { withPeer } from "./postgres.ts";

// 5万席の挿入・区画の照合を実 DB で行うため、このテストの制限時間を個別に設ける。
dbTest("5万席を同時・再投入しても25区画と自由席の販売数を保つ", { timeout: 30_000 }, async ({ db }) => {
  const client = drizzle(db);
  await withPeer(db, (peer) => Promise.all([seedCatalog(client), seedCatalog(drizzle(peer))]));
  expect(await client.select({ count: count() }).from(events)).toEqual([{ count: 2 }]);
  const types = await client.select().from(ticketTypes);
  expect(types).toHaveLength(2);
  const reserved = types.find((t) => t.kind === "reserved");
  const general = types.find((t) => t.kind === "general");
  if (!reserved || !general || general.quota === null) throw new Error("指定席と定員のある自由席が必要");
  const saleSeats = await client
    .select({
      sectionId: seats.sectionId,
      sortOrder: seats.sortOrder,
      seatId: seats.id,
    })
    .from(performanceSeats)
    .innerJoin(seats, eq(performanceSeats.seatId, seats.id))
    .where(eq(performanceSeats.ticketTypeId, reserved.id));
  const sections = seatSections(reserved.performanceId, saleSeats);
  expect(sections).toHaveLength(25);
  expect(new Set(sections.map((s) => s.sectionId)).size).toBe(25);
  expect(sections.every((s) => s.seatIds.length === 2000)).toBe(true);
  expect(new Set(sections.flatMap((s) => s.seatIds)).size).toBe(50_000);
  expect(stockPools(general.performanceId, general.id, general.quota).map((pool) => pool.capacity)).toEqual([
    1667, 1667, 1666,
  ]);

  await client.update(ticketTypes).set({ sold: 3 }).where(eq(ticketTypes.id, general.id));
  await seedCatalog(client);
  expect(
    await client.select({ sold: ticketTypes.sold }).from(ticketTypes).where(eq(ticketTypes.id, general.id)),
  ).toEqual([{ sold: 3 }]);
  expect(await client.select({ count: count() }).from(performanceSeats)).toEqual([{ count: 50_000 }]);
});
