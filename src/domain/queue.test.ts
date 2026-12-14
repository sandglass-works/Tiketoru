import { expect, it } from "vitest";
import {
  advanceFrontier,
  issueQuotas,
  bucketOf,
  compareRank,
  shardIndex,
  shardName,
  uniform,
  mergeBands,
  planFrontier,
  queueScore,
  queueState,
  waitEstimate,
  type QueueSettings,
} from "./queue.ts";

const config: QueueSettings = {
  performance: "sample",
  starts: 1000,
  ends: 10000,
  rate: 2,
  maximum: 4,
  status: "scheduled",
};
it("販売開始の直前まで乱択し、開始ちょうどからは次のミリ秒を追い越さない", () => {
  expect(queueScore(999, 1000, 0.75)).toBe(0.75);
  expect(queueScore(1000, 1000, 0)).toBe(1);
  expect(queueScore(2222, 1000, 0.5)).toBeCloseTo(2.2225, 8);
  expect(queueScore(1000, 1000, 0.999)).toBeLessThan(queueScore(1001, 1000, 0));
  expect(compareRank({ score: 1, ticket: "a" }, { score: 1, ticket: "b" })).toBeLessThan(0);
  expect([0, 0.99999, 1, 1.999, 2].map(bucketOf)).toEqual([0, 1023, 1024, 1024, 1025]);
});
it("複数区画の分布を集め、毎秒の予算・残り枠・待機人数の最小で境界を切る", () => {
  const bands = mergeBands([
    [
      { bucket: 0, count: 1 },
      { bucket: 9, count: 2 },
    ],
    [{ bucket: 9, count: 3 }],
  ]);
  expect(bands).toEqual([
    { bucket: 0, count: 1 },
    { bucket: 9, count: 5 },
  ]);
  expect(planFrontier(config, 1000, 0, bands)).toEqual({ limit: 2, lastBucket: 9 });
  expect(planFrontier(config, 2000, 3, bands)).toEqual({ limit: 1, lastBucket: 0 });
  expect(planFrontier(config, 2000, 4, bands)).toEqual({ limit: 0, lastBucket: -1 });
  expect(planFrontier(config, 2000, 0, bands).limit).toBe(4);
  expect(planFrontier(config, 2000, 0, bands.slice(0, 1)).limit).toBe(1);
});
it("販売時刻、一時停止、在庫回復と問い合わせのゆらぎを判定する", () => {
  expect(queueState(config, 999, false)).toBe("before_sale");
  expect(queueState(config, 1000, true)).toBe("sold_out");
  expect(queueState(config, 1000, false)).toBe("waiting");
  expect(queueState({ ...config, status: "paused" }, 1000, true)).toBe("paused");
  expect(queueState(config, 10000, false)).toBe("closed");
  expect(queueState({ ...config, status: "closed" }, 1000, false)).toBe("closed");
  const snapshot = { state: "waiting" as const, at: 0, frontier: null, rate: 2, bands: [{ bucket: 1024, count: 160 }] };
  expect(waitEstimate(snapshot, 1.5, 0)).toEqual({ ahead: 80, etaSeconds: 40, pollAfterMs: 24000 });
  expect(waitEstimate(snapshot, 1, 1).pollAfterMs).toBe(6000);
});

it("同一区間の候補を区画横断で順位順に選び、同点でも境界と上限を保つ", () => {
  const a = { shard: 1, score: 0.1, ticket: "a" },
    b = { ...a, shard: 0, ticket: "b" },
    c = { ...b, ticket: "c" };
  const result = advanceFrontier(null, [c, b, a], 2, [{ bucket: bucketOf(a.score), count: 3 }]);
  expect(result.frontier).toEqual({ score: b.score, ticket: "b" });
  expect(result.tickets.slice(0, 2)).toEqual([["b"], ["a"]]);
  expect(result.waiting).toEqual([{ bucket: bucketOf(a.score), count: 1 }]);
  expect(advanceFrontier(b, [a], 1, result.waiting).frontier).toEqual(b);
  expect(issueQuotas([9, 5, 0], 3, 1)).toEqual([1, 2, 0]);
  expect(issueQuotas([1, 8, 6], 100, 0)).toEqual([1, 8, 6]);
});

it("区画は会員ごとに安定し、順番の乱数は開始前の範囲に入る", async () => {
  const values = await Promise.all(["first", "second", "third", "fourth"].map(shardIndex));
  expect(await shardIndex("second")).toBe(values[1]);
  expect(new Set(values).size).toBeGreaterThan(1);
  expect(values.every((i) => Number.isInteger(i) && i >= 0 && i < 32)).toBe(true);
  expect(shardName("first", 2)).not.toBe(shardName("second", 2));
  const fractions = Array.from({ length: 16 }, uniform);
  expect(fractions.every((value) => value >= 0 && value < 1)).toBe(true);
  expect(new Set(fractions).size).toBeGreaterThan(1);
});
it("境界が区間の途中なら残りの区間で人数を按分し、後続の区間を数えない", () => {
  for (const [front, score] of [
    [0.25 / 1024, 0.625 / 1024],
    [1.25, 1.625],
  ] as const) {
    const bucket = bucketOf(score);
    const bands = mergeBands([[{ bucket: bucket + 1, count: 8 }], [{ bucket, count: 60 }]]);
    expect(bands.map((b) => b.bucket)).toEqual([bucket, bucket + 1]);
    const snapshot = { at: 0, state: "waiting" as const, rate: 1, frontier: { score: front, ticket: "a" }, bands };
    expect(waitEstimate(snapshot, score, 0.5)).toEqual({ ahead: 30, etaSeconds: 30, pollAfterMs: 5000 });
  }
  const first = { score: 0.15, ticket: "b", shard: 0 },
    next = { score: 0.25, ticket: "a", shard: 1 };
  expect(compareRank(first, next)).toBeLessThan(0);
  expect(compareRank(first, first)).toBe(0);
  const result = advanceFrontier(first, [next], 1, [{ bucket: bucketOf(next.score), count: 1 }]);
  expect(result.frontier).toEqual({ score: next.score, ticket: next.ticket });
  expect(result.waiting).toEqual([]);
});
