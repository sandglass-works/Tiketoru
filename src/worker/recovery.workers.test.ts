import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { expect, inject, it } from "vitest";
import { trialSale } from "../../scripts/load/fixture.ts";
import { staffCaller } from "../../tests/workers/staff.ts";
import { withDatabase } from "../db/connection.ts";
import { auditLogs } from "../db/schema/settlement.ts";
import { inventoryName } from "../domain/inventory.ts";
import { canResume, recoveryReport } from "../domain/recovery.ts";
import { now } from "../lib/time.ts";

it("販売の停止権限だけでは在庫の点検も復元もできない", async () => {
  const staff = staffCaller(["pauseSales"]);
  const base = "/performances/" + crypto.randomUUID();
  expect((await staff.get(base + "/inventory")).status).toBe(403);
  expect((await staff.post(base + "/restore", { revision: 1 })).status).toBe(403);
});

it.skipIf(!inject("workerDatabaseUrl"))(
  "反映済みの停止版に限り復元し、未決着の席と自由席の不一致を検出する",
  async () => {
    if (!env.HYPERDRIVE) throw new Error("実 DB が必要です");
    await withDatabase(env.HYPERDRIVE.connectionString, async (db) => {
      const { performanceId, seatIds, sectionId, generalId } = await trialSale(
        db,
        1,
        inject("shoppingFixture").performanceId,
      );
      const staff = staffCaller();
      const base = "/performances/" + performanceId;
      const inspect = async () => recoveryReport.parse(await (await staff.get(base + "/inventory")).json());
      const restore = (revision: number, key?: string) => staff.post(base + "/restore", { revision }, key);
      expect((await restore(0)).status).toBe(409);
      expect((await staff.post(base + "/pause", { reason: "incident" })).status).toBe(204);
      expect(await inspect()).toMatchObject({ status: "paused", revision: 1, appliedRevision: 1, pauseApplied: true });
      const section = exports.SeatSection.getByName(inventoryName(performanceId, sectionId, 0));
      const hold = { holdId: crypto.randomUUID(), memberId: crypto.randomUUID(), expiresAt: now().getTime() + 60000 };
      await section.initialize(seatIds);
      await section.hold(hold, seatIds);
      expect((await inspect()).held).toBe(1);
      expect((await restore(1)).status).toBe(409);
      expect(await section.commit(hold.holdId)).toBe(true);
      expect((await restore(0)).status).toBe(409);
      expect((await inspect()).onlyInventory).toBe(1);
      const key = crypto.randomUUID();
      expect((await restore(1, key)).status).toBe(204);
      expect((await restore(1, key)).status).toBe(204);
      expect(canResume(await inspect())).toBe(true);
      const records = await db.select().from(auditLogs).where(eq(auditLogs.targetId, performanceId));
      expect(records.filter((r) => r.action === "restore_requested")).toHaveLength(4);
      const pool = exports.StockPool.getByName(inventoryName(performanceId, generalId, 0));
      await pool.initialize(1);
      await pool.hold(hold, 1);
      expect(await pool.commit(hold.holdId)).toBe(true);
      const report = await inspect();
      expect(report.generalMismatch).toBe(1);
      expect(canResume(report)).toBe(false);
      expect((await restore(1)).status).toBe(204);
      expect((await inspect()).generalMismatch).toBe(1);
    });
  },
  20000,
);
