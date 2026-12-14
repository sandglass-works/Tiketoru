import { exports } from "cloudflare:workers";
import { stockPools } from "../domain/inventory-layout.ts";
import { inventoryName, type HoldRequest } from "../domain/inventory.ts";

type Pool = ReturnType<typeof stockPools>[number];

export function stockPool(pool: Pool) {
  return exports.StockPool.getByName(inventoryName(pool.performanceId, pool.ticketTypeId, pool.part));
}

/** 再送時も同じ開始分割と順序。明示的に不足と記録された場合だけ次の分割へ進む。 */
export async function holdStock(
  performanceId: string,
  ticketTypeId: string,
  quota: number,
  request: HoldRequest,
  quantity: number,
) {
  const pools = stockPools(performanceId, ticketTypeId, quota);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(request.holdId));
  const start = new DataView(digest).getUint32(0) % pools.length;
  let attempt = request;
  for (const pool of [...pools.slice(start), ...pools.slice(0, start)]) {
    const stub = stockPool(pool);
    const { state, expiresAt } = await stub.tryPart(attempt, quantity, pool.capacity, pools.length === 1);
    if (state !== "unavailable") return { state, part: pool.part };
    attempt = { ...attempt, expiresAt };
  }
  const [first, ...donors] = pools;
  if (!first) throw new Error("寄せ直し先の分割がありません");
  const destination = stockPool(first);
  for (const donor of donors) {
    const total = await stockPool(donor).takeFree(request.holdId);
    await destination.receiveFree(inventoryName(performanceId, ticketTypeId, donor.part), total);
  }
  const { state } = await destination.tryPart(attempt, quantity, first.capacity, true);
  return { state, part: first.part };
}
