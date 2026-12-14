/** 1つの SeatSection が受け持つ指定席の上限。 */
export const MAX_SECTION_SEATS = 2_000;

interface SaleSeat {
  seatId: string;
  sectionId: string;
  sortOrder: number;
}

interface SeatSection {
  performanceId: string;
  sectionId: string;
  part: number;
  seatIds: string[];
}

/** 1日程で販売する席（performance_seats と seats を結んだ行）を会場区画ごとに割り当てる。 */
export function seatSections(performanceId: string, seats: readonly SaleSeat[]): SeatSection[] {
  const sorted = seats.toSorted(
    (a, b) => a.sectionId.localeCompare(b.sectionId) || a.sortOrder - b.sortOrder || a.seatId.localeCompare(b.seatId),
  );
  const sections: SeatSection[] = [];
  let current: SeatSection | undefined;
  for (const seat of sorted) {
    if (!current || current.sectionId !== seat.sectionId || current.seatIds.length === MAX_SECTION_SEATS) {
      const part = current?.sectionId === seat.sectionId ? current.part + 1 : 0;
      current = { performanceId, sectionId: seat.sectionId, part, seatIds: [] };
      sections.push(current);
    }
    current.seatIds.push(seat.seatId);
  }
  return sections;
}

/** 1日程・1自由席種の定員を StockPool の初期容量へ配る。販売済み枚数に依存しない。 */
export function stockPools(performanceId: string, ticketTypeId: string, quota: number) {
  if (!Number.isSafeInteger(quota) || quota < 0) throw new RangeError("自由席の定員には0以上の整数が必要です");
  const parts = Math.min(16, Math.max(1, Math.ceil(quota / 2_000)));
  const base = Math.floor(quota / parts);
  const remainder = quota % parts;
  return Array.from({ length: parts }, (_, part) => ({
    performanceId,
    ticketTypeId,
    part,
    capacity: base + (part < remainder ? 1 : 0),
  }));
}
