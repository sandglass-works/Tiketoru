import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { expect, inject, it } from "vitest";
import { createSale } from "../../tests/db/sale.ts";
import type {} from "../../tests/db/worker-context.ts";
import { withDatabase } from "../db/connection.ts";
import { performances } from "../db/schema/catalog.ts";
import { tickets } from "../db/schema/sales.ts";
import { inventoryName } from "../domain/inventory.ts";
import { now } from "../lib/time.ts";
import { compareSeatInventory } from "./compare-inventory.ts";
import { restoreSeatInventory } from "../durable/restore-inventory.ts";

it.skipIf(!inject("workerDatabaseUrl"))("販売停止後の復元で有効・使用済みだけを売れた席にする", async () => {
  if (!env.HYPERDRIVE) throw new Error("実 DB の束縛が必要です");
  await withDatabase(env.HYPERDRIVE.connectionString, async (db) => {
    const sale = await createSale(db);
    const section = exports.SeatSection.getByName(inventoryName(sale.performanceId, sale.sectionId, 0));
    const restore = () => restoreSeatInventory(db, sale.performanceId);
    await expect(restore()).rejects.toThrow("販売を停止");
    await db.update(performances).set({ status: "paused" }).where(eq(performances.id, sale.performanceId));
    const item = await sale.newItem();
    await db.insert(tickets).values({
      performanceId: sale.performanceId,
      seatId: sale.seatId,
      userId: sale.userId,
      orderItemId: item,
      status: "valid",
    });
    const compare = () => compareSeatInventory(db, sale.performanceId);
    expect(await compare()).toEqual({ onlyInventory: 0, onlyTickets: 1, differentOwner: 0 });
    const sold = [{ holdId: sale.holdId, memberId: sale.userId, seatId: sale.seatId }];
    for (const status of ["valid", "used"] as const) {
      await db.update(tickets).set({ status }).where(eq(tickets.orderItemId, item));
      await restore();
      expect(await section.sold()).toEqual(sold);
      expect(await compare()).toEqual({ onlyInventory: 0, onlyTickets: 0, differentOwner: 0 });
      expect(await section.commit(sale.holdId)).toBe(true);
      const result = await section.hold(
        { holdId: crypto.randomUUID(), memberId: "次", expiresAt: now().getTime() + 60000 },
        [sale.seatId],
      );
      expect(result).toBe("unavailable");
    }
    await section.restore([sale.seatId], [{ seatId: sale.seatId, memberId: sale.userId, holdId: crypto.randomUUID() }]);
    expect(await compare()).toMatchObject({ differentOwner: 1 });
    await db.update(tickets).set({ status: "void" }).where(eq(tickets.orderItemId, item));
    expect(await compare()).toMatchObject({ onlyInventory: 1 });
    await restore();
    expect(await section.available()).toEqual([sale.seatId]);
    expect(await section.sold()).toEqual([]);
  });
});
