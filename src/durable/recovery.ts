import { exports } from "cloudflare:workers";
import type { Database } from "../db/connection.ts";
import { recoveryData } from "../db/recovery.ts";
import { sectionSizes } from "../db/shopping.ts";
import { QUEUE_SHARDS, shardName, type SaleStatus } from "../domain/queue.ts";
import { inventoryName } from "../domain/inventory.ts";
import { MAX_SECTION_SEATS, stockPools } from "../domain/inventory-layout.ts";
import { stockPool } from "./stock-routing.ts";

export async function recoveryChecks(
  db: Database,
  performance: string,
  applied: { status: SaleStatus | null; revision: number },
) {
  const data = await recoveryData(db, performance);
  if (!data) return null;
  const { status, revision, pendingChanges, general, sale } = data;
  let pauseApplied =
    (status === "paused" || status === "closed") && status === applied.status && revision === applied.revision;
  let occupied = 0,
    held = 0;
  for (let i = 0; i < QUEUE_SHARDS; i++) {
    const shard = exports.QueueShard.getByName(shardName(performance, i));
    occupied += (await shard.report()).occupied;
    if (pauseApplied) {
      const snapshot = await shard.snapshot();
      if (snapshot?.state !== "paused" && snapshot?.state !== "closed") pauseApplied = false;
    }
  }
  for (const { sectionId, size } of await sectionSizes(db, performance)) {
    for (let part = 0; part < Math.ceil(size / MAX_SECTION_SEATS); part++)
      held += await exports.SeatSection.getByName(inventoryName(performance, sectionId, part)).heldCount();
  }
  let generalMismatch = sale.generalStockMismatch;
  for (const type of general) {
    if (type.quota === null || type.sold === null) throw new Error("自由席の定員と販売数が必要です");
    let capacity = 0,
      sold = 0;
    for (const pool of stockPools(performance, type.id, type.quota)) {
      const actual = await stockPool(pool).inspect(pool.capacity);
      capacity += actual.capacity;
      sold += actual.sold;
      held += actual.held;
    }
    if (capacity !== type.quota || sold !== type.sold) generalMismatch++;
  }
  return {
    status,
    revision,
    appliedStatus: applied.status,
    appliedRevision: applied.revision,
    pauseApplied,
    occupied,
    held,
    generalMismatch,
    pendingChanges,
    openOrders: sale.openOrders,
    unsettledPayments: sale.unsettledPayments,
    confirmedOrders: sale.confirmedOrders,
    issuedTickets: sale.issuedTickets,
  };
}
