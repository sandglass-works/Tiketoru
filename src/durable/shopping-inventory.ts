import { exports } from "cloudflare:workers";
import { inventoryName, type HoldRequest } from "../domain/inventory.ts";
import { MAX_SECTION_SEATS, stockPools } from "../domain/inventory-layout.ts";
import {
  receipt,
  type HoldOutcome,
  type SeatBlock,
  type SectionSize,
  type GeneralType,
  type Selection,
} from "../domain/shopping.ts";
import { holdStock, stockPool } from "./stock-routing.ts";

const section = (name: string) => exports.SeatSection.getByName(name);

export async function initializeSeats(blocks: SeatBlock[]) {
  for (const block of blocks) await section(block.name).initialize(block.seatIds);
}

export async function freeSeats(names: string[]) {
  const seats: string[] = [];
  for (const name of names) seats.push(...(await section(name).available()));
  return seats;
}

export async function remaining(performanceId: string, groups: SectionSize[], types: GeneralType[]) {
  const sections = [];
  for (const { sectionId, size } of groups) {
    let available = size;
    for (let part = 0; part < Math.ceil(size / MAX_SECTION_SEATS); part++) {
      available -= await section(inventoryName(performanceId, sectionId, part)).occupiedCount();
    }
    sections.push({ sectionId, available });
  }
  const general = [];
  for (const { ticketTypeId, quota } of types) {
    if (quota === null) throw new Error("自由席の定員が必要です");
    let available = 0;
    for (const pool of stockPools(performanceId, ticketTypeId, quota)) {
      const stub = stockPool(pool);
      await stub.initialize(pool.capacity);
      available += (await stub.counts()).available;
    }
    general.push({ ticketTypeId, available });
  }
  return { sections, general };
}

function inventoryFor(selection: Selection, part: number | null) {
  if (selection.kind === "reserved") return selection.blocks.map((block) => section(block.name));
  if (part === null) throw new Error("自由席の仮押さえ先が必要です");
  return [exports.StockPool.getByName(inventoryName(selection.performanceId, selection.ticketTypeId, part))];
}

export async function changeSelection(
  selection: Selection,
  holdId: string,
  part: number | null,
  action: "commit" | "release" | "void" | number,
) {
  for (const stub of inventoryFor(selection, part)) {
    if (action === "release") await stub.release(holdId);
    else {
      const updated = typeof action === "number" ? await stub.extend(holdId, action) : await stub[action](holdId);
      if (!updated) return false;
    }
  }
  return true;
}

export async function reserveSelection(
  selection: Selection,
  request: HoldRequest,
  storage: DurableObjectStorage,
): Promise<{ outcome: HoldOutcome; part: number | null }> {
  if (selection.kind === "general") {
    const { state, part } = await holdStock(
      selection.performanceId,
      selection.ticketTypeId,
      selection.quota,
      request,
      selection.quantity,
    );
    return {
      outcome: state === "held" ? receipt(request.holdId, request.expiresAt, selection) : { code: "sold_out" },
      part,
    };
  }
  // 各区画が同じ ID の結果を保持する。中断時は先頭から同じ割り当てをたどれる。
  const rollbackKey = "rollback:" + request.holdId;
  let rejected = storage.kv.get<string[]>(rollbackKey);
  if (!rejected) {
    for (const block of selection.blocks) {
      const attempt = await section(block.name).trySeats(request, block.seatIds);
      if (attempt.state === "held") continue;
      rejected = attempt.unavailableSeats;
      storage.kv.put(rollbackKey, rejected);
      break;
    }
  }
  if (rejected) {
    await changeSelection(selection, request.holdId, null, "release");
    const availableSeats = await freeSeats(selection.blocks.map((b) => b.name));
    const available = new Set(availableSeats);
    const unavailableSeats = new Set([
      ...rejected,
      ...selection.blocks.flatMap((b) => b.seatIds.filter((id) => !available.has(id))),
    ]);
    return { outcome: { code: "seat_taken", unavailableSeats: [...unavailableSeats], availableSeats }, part: null };
  }
  return { outcome: receipt(request.holdId, request.expiresAt, selection), part: null };
}
