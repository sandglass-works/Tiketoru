import { env } from "cloudflare:workers";
import { expect, inject, it } from "vitest";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { trialSale } from "../../scripts/load/fixture.ts";
import { enter, member } from "../../tests/workers/shopping.ts";
import { withDatabase } from "../db/connection.ts";
import { inspectSales, salesConsistent } from "../db/load-integrity.ts";
import { tickets } from "../db/schema/sales.ts";
import loadEntry from "./load-entry.ts";

async function visitTrial(request: Request) {
  const url = new URL(request.url);
  const origin = "http://127.0.0.1";
  const local = new Request(origin + url.pathname + url.search, request);
  local.headers.set("Origin", origin);
  const ctx = createExecutionContext();
  const response = await loadEntry.fetch(local, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

it.skipIf(!inject("workerDatabaseUrl"))(
  "指定席の同時購入で、勝者の会員だけに1枚発券する",
  async () => {
    if (!env.HYPERDRIVE) throw new Error("テスト用 DB が必要です");

    await withDatabase(env.HYPERDRIVE.connectionString, async (db) => {
      const {
        performanceId,
        seatIds: [seat, other],
      } = await trialSale(db, 4, inject("shoppingFixture").performanceId);
      const base = "/performances/" + performanceId;
      const buyers = await Promise.all([member(db, visitTrial), member(db, visitTrial)]);
      for (const visit of buyers) {
        await enter(visit, performanceId);
        expect((await visit(base + "/shopping", "POST", {})).status).toBe(201);
      }
      const attempts = await Promise.all(
        buyers.map(async (visit) => ({
          visit,
          res: await visit(base + "/holds", "POST", { seats: [seat] }),
        })),
      );
      expect(attempts.map(({ res }) => res.status).sort()).toEqual([201, 409]);
      const winner = attempts.find(({ res }) => res.status === 201),
        loser = attempts.find(({ res }) => res.status === 409);
      if (!winner || !loser) throw new Error("勝者と敗者が必要です");
      const conflict = z
        .object({
          code: z.literal("seat_taken"),
          availableSeats: z.array(z.uuid()),
          unavailableSeats: z.array(z.uuid()),
        })
        .parse(await loser.res.json());
      expect(conflict.unavailableSeats).toEqual([seat]);
      expect(conflict.availableSeats).toContain(other);
      expect(conflict.availableSeats).not.toContain(seat);
      const { holdId } = z.object({ holdId: z.string() }).parse(await winner.res.json());
      expect((await winner.visit("/orders", "POST", { holdId })).status).toBe(201);
      await expect
        .poll(() => inspectSales(db, performanceId), { timeout: 12000, interval: 250 })
        .toMatchObject({ confirmedOrders: 1, issuedTickets: 1 });
      expect(
        await db
          .select({ seat: tickets.seatId, owner: tickets.userId })
          .from(tickets)
          .where(eq(tickets.performanceId, performanceId)),
      ).toEqual([{ seat, owner: winner.visit.id }]);
      expect(salesConsistent(await inspectSales(db, performanceId))).toBe(true);
      const inventory = await visitTrial(
        new Request("http://127.0.0.1/api/load/inventory?performance=" + performanceId),
      );
      expect(await inventory.json()).toMatchObject({
        onlyInventory: 0,
        onlyTickets: 0,
        differentOwner: 0,
      });
    });
  },
  25000,
);
