import { exports } from "cloudflare:workers";
import type { Database } from "../db/connection.ts";
import { readSeatInventory } from "../db/inventory.ts";
import { inventoryName, type SoldSeat } from "../domain/inventory.ts";

type Difference = "onlyInventory" | "onlyTickets" | "differentOwner";

async function differences(db: Database, performanceId: string) {
  const found = new Map<string, Difference>();
  for (const section of await readSeatInventory(db, performanceId)) {
    const name = inventoryName(performanceId, section.sectionId, section.part);
    const stored = await exports.SeatSection.getByName(name).sold();
    const expected = new Map(section.sold.map((row) => [row.seatId, row]));
    function record(kind: Difference, seat: SoldSeat, other?: SoldSeat) {
      found.set(
        JSON.stringify([name, seat.seatId, kind, seat.holdId, seat.memberId, other?.holdId, other?.memberId]),
        kind,
      );
    }
    for (const seat of stored) {
      const ticket = expected.get(seat.seatId);
      if (!ticket) record("onlyInventory", seat);
      else if (ticket.holdId !== seat.holdId || ticket.memberId !== seat.memberId)
        record("differentOwner", seat, ticket);
      expected.delete(seat.seatId);
    }
    for (const ticket of expected.values()) record("onlyTickets", ticket);
  }
  return found;
}

export async function compareSeatInventory(db: Database, performanceId: string) {
  const counts = { onlyInventory: 0, onlyTickets: 0, differentOwner: 0 };
  const first = await differences(db, performanceId);
  if (first.size) {
    for (const [key, kind] of await differences(db, performanceId)) {
      if (first.has(key)) counts[kind]++;
    }
    if (Object.values(counts).some((n) => n > 0))
      console.warn({ event: "seat_inventory_mismatch", performanceId, ...counts });
  }
  return counts;
}
