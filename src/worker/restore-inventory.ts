import { readPerformance } from "../db/catalog.ts";
import { exports } from "cloudflare:workers";
import type { Database } from "../db/connection.ts";
import { readSeatInventory } from "../db/inventory.ts";
import { inventoryName } from "../domain/inventory.ts";

/** @public 販売と確定を停止した日程を、運用・照合の Worker から復元する内部の口。 */
export async function restoreSeatInventory(db: Database, performanceId: string) {
  const performance = await readPerformance(db, performanceId);
  if (!performance || (performance.status !== "paused" && performance.status !== "closed")) {
    throw new Error("販売を停止した日程だけを復元できます");
  }
  for (const section of await readSeatInventory(db, performanceId)) {
    const name = inventoryName(performanceId, section.sectionId, section.part);
    await exports.SeatSection.getByName(name).restore(section.seatIds, section.sold);
  }
}
