import { expect, it } from "vitest";
import { arrivalPlan } from "./arrivals.ts";

it.each([
  { rate: 2, seconds: 4, buyers: 8 },
  { rate: 4, seconds: 4, buyers: 16 },
  { rate: 8, seconds: 30, buyers: 240 },
])("毎秒 $rate 人の到着で、終了境界を含めても予定した $buyers 人だけを送る", ({ rate, seconds, buyers }) => {
  const { durationMs } = arrivalPlan(rate, seconds);
  // k6 は開始時刻から等間隔に送る。終了と次の到着が同時に起きると1反復増えうる。
  const interval = 1000 / rate;
  expect(durationMs).toBeGreaterThan((buyers - 1) * interval);
  expect(durationMs).toBeLessThan(buyers * interval);
});

it.each([2, 4])("毎秒 %i 人で反復が観測した p95 の9.48秒続いても VU を事前に確保できる", (rate) => {
  expect(arrivalPlan(rate, 4).preAllocatedVUs).toBeGreaterThanOrEqual(Math.ceil(rate * 9.48));
});
