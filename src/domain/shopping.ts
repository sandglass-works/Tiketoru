export const SHOPPING_IDLE_MS = 10 * 60_000;
export const HOLD_MS = 10 * 60_000;

export type SeatBlock = { name: string; seatIds: string[] };
type Item = { ticketTypeId: string; priceYen: number; seatId?: string };
export type Selection =
  | { kind: "reserved"; blocks: SeatBlock[]; items: Item[] }
  | { kind: "general"; performanceId: string; ticketTypeId: string; quota: number; quantity: number; priceYen: number };

export type PurchaseCount = { quantity: number; confirmedIds: string[]; limit: number };
export type HoldOutcome =
  | { code: "held"; holdId: string; expiresAt: string; items: Item[]; totalYen: number }
  | { code: "seat_taken"; unavailableSeats: string[]; availableSeats: string[] }
  | { code: "sold_out" | "limit_exceeded" | "not_admitted" };

export function withinLimit(count: PurchaseCount, active: { holdId: string; quantity: number }[], requested: number) {
  const confirmed = new Set(count.confirmedIds);
  const held = active.reduce((sum, row) => sum + (confirmed.has(row.holdId) ? 0 : row.quantity), 0);
  return count.quantity + held + requested <= count.limit;
}

export function receipt(holdId: string, expiresAt: number, selection: Selection): HoldOutcome {
  const items =
    selection.kind === "reserved"
      ? selection.items
      : Array.from({ length: selection.quantity }, () => ({
          ticketTypeId: selection.ticketTypeId,
          priceYen: selection.priceYen,
        }));
  return {
    code: "held",
    holdId,
    expiresAt: new Date(expiresAt).toISOString(),
    items,
    totalYen: items.reduce((total, item) => total + item.priceYen, 0),
  };
}

export type Admission = {
  joined?: number;
  jti: string;
  expiresAt: number;
  performance: string;
  member: string;
  shard: number;
};
export type Held = Extract<HoldOutcome, { code: "held" }>;

export function shopperName(performanceId: string, memberId: string) {
  return JSON.stringify([performanceId, memberId]);
}

export type Begin = { code: "started"; expiresAt: string } | { code: "not_admitted" | "sale_paused" };
export type SectionSize = { sectionId: string; size: number };
export type GeneralType = { ticketTypeId: string; quota: number | null };
type Availability = {
  sections: { sectionId: string; available: number }[];
  general: { ticketTypeId: string; available: number }[];
};

/** Worker と購入セッションの RPC 契約。画面が読む API の型にも使う。 */
export interface Shopper {
  prepareHold(key: string): Promise<HoldOutcome | null>;
  started(key: string): Promise<string | null>;
  start(key: string, token: Admission, paused: boolean): Promise<Begin>;
  visit(): Promise<boolean>;
  sections(performanceId: string, groups: SectionSize[], types: GeneralType[]): Promise<Availability>;
  seats(blocks: SeatBlock[]): Promise<string[]>;
  hold(
    key: string,
    performanceId: string,
    memberId: string,
    selection: Selection,
    initial: SeatBlock[],
    count: PurchaseCount,
  ): Promise<HoldOutcome>;
  checkout(holdId: string): Promise<Held | null>;
  commit(holdId: string): Promise<boolean>;
  ticketsIssued(holdId: string, notificationId: string, confirmedAt: number): Promise<void>;
  finishOrder(holdId: string): Promise<void>;
  voidInventory(holdId: string): Promise<void>;
  closeOrder(holdId: string): Promise<void>;
  release(holdId: string): Promise<boolean>;
}
