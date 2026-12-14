import type { HOLD_STATES } from "./statuses.ts";

export type HoldState = (typeof HOLD_STATES)[number];
export type HoldRequest = {
  holdId: string;
  memberId: string;
  expiresAt: number;
};

export type HoldRecord = HoldRequest & { target: string; quantity: number; state: HoldState };
export type HoldResult = HoldState | "conflict";
export type HoldAction = "extend" | "commit" | "release" | "void";

function stateAt(row: HoldRecord, time: number) {
  return row.state === "held" && row.expiresAt <= time ? "expired" : row.state;
}

/** 再送は最初の割り当てに従う。寄せ直しの後だけ、分割 0 で不足を一度判定し直す。 */
export function decideHold(
  previous: HoldRecord | undefined,
  request: HoldRequest,
  target: string,
  quantity: number,
  available: number,
  time: number,
  consolidated: boolean,
): HoldResult {
  if (
    !request.holdId ||
    !request.memberId ||
    !Number.isSafeInteger(request.expiresAt) ||
    !Number.isSafeInteger(quantity) ||
    quantity < 1
  )
    throw new RangeError("仮押さえの識別子・期限・枚数が不正です");
  if (previous) {
    if (previous.memberId !== request.memberId || previous.target !== target) return "conflict";
    if (previous.state !== "unavailable" || !consolidated) return stateAt(previous, time);
  }
  if ((previous?.expiresAt ?? request.expiresAt) <= time) return "expired";
  if (available >= quantity) return "held";
  return consolidated ? "sold_out" : "unavailable";
}

export function nextHoldState(row: HoldRecord, action: HoldAction, time: number): HoldState | null {
  const state = stateAt(row, time);
  switch (action) {
    case "extend":
      return state === "held" ? state : null;
    case "release":
      return state === "held" || state === "released" ? "released" : null;
    case "commit":
      return state === "held" || state === "sold" ? "sold" : state === "void" ? state : null;
    case "void":
      return state === "sold" || state === "void" ? "void" : null;
  }
}

export function inventoryName(performanceId: string, groupId: string, part: number) {
  return JSON.stringify([performanceId, groupId, part]);
}

export interface SoldSeat {
  seatId: string;
  memberId: string;
  holdId: string;
}
