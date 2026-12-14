import { expect, it } from "vitest";
import { seatSections, stockPools } from "./inventory-layout.ts";

it.each([
  [0, []],
  [2_000, [2_000]],
  [2_001, [2_000, 1]],
  [50_000, Array<number>(25).fill(2_000)],
] as const)("同じ会場区画の %i 席を順番どおり、各席1回だけ割り当てる", (count, sizes) => {
  const seats = Array.from({ length: count }, (_, i) => ({ seatId: String(i), sectionId: "A", sortOrder: i }));
  const sections = seatSections("公演日程", seats.toReversed());
  expect(sections.map((s) => s.seatIds.length)).toEqual(sizes);
  expect(sections.flatMap((s) => s.seatIds)).toEqual(seats.map((s) => s.seatId));
  expect(sections.map(({ performanceId, sectionId, part }) => ({ performanceId, sectionId, part }))).toEqual(
    sizes.map((_, part) => ({
      performanceId: "公演日程",
      sectionId: "A",
      part,
    })),
  );
});

it("会場区画を混ぜず、同じ表示順の席も入力行の並びによらず割り当たる", () => {
  const seats = [
    { seatId: "b", sectionId: "A", sortOrder: 0 },
    { seatId: "z", sectionId: "B", sortOrder: 0 },
    { seatId: "a", sectionId: "A", sortOrder: 0 },
  ];
  const expected = [
    { performanceId: "P", sectionId: "A", part: 0, seatIds: ["a", "b"] },
    { performanceId: "P", sectionId: "B", part: 0, seatIds: ["z"] },
  ];
  expect(seatSections("P", seats)).toEqual(expected);
  expect(seatSections("P", seats.toReversed())).toEqual(expected);
});

it.each([
  [0, [0]],
  [2_000, [2_000]],
  [2_001, [1_001, 1_000]],
  [32_001, [2_001, ...Array<number>(15).fill(2_000)]],
] as const)("自由席 %i 枚の容量を1〜16分割へ余りまで配る", (quota, capacities) => {
  const pools = stockPools("P", "T", quota);
  expect(pools).toEqual(
    capacities.map((capacity, part) => ({ performanceId: "P", ticketTypeId: "T", part, capacity })),
  );
  expect(pools.reduce((sum, pool) => sum + pool.capacity, 0)).toBe(quota);
});

it("負数や小数の定員は扱えない", () => {
  for (const quota of [-1, 0.5, NaN, Infinity]) expect(() => stockPools("P", "T", quota)).toThrow(RangeError);
});
