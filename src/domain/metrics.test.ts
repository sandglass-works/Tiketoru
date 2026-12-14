import { afterEach, expect, it, vi } from "vitest";
import { recordMetric } from "./metrics.ts";

afterEach(() => vi.restoreAllMocks());

it("外部への書き込みと手元の表示に同じ点を使い、返金の件数と照合の結果を区別する", () => {
  const writeDataPoint = vi.fn(),
    info = vi.spyOn(console, "info").mockImplementation(() => {});
  const env = { BUSINESS_METRICS: { writeDataPoint }, LOCAL_METRICS_LOG: true };
  recordMetric(env, "refunded");
  recordMetric(env, "unresolved_orders", 2);
  recordMetric(env, "inventory_mismatches", 0);
  recordMetric(env, "join_to_confirm_ms", -1);
  const points = [
    { indexes: ["refunded"], blobs: ["refunded"], doubles: [1] },
    { indexes: ["unresolved_orders"], blobs: ["unresolved_orders"], doubles: [2] },
    { indexes: ["inventory_mismatches"], blobs: ["inventory_mismatches"], doubles: [0] },
  ];
  expect(writeDataPoint.mock.calls).toEqual(points.map((point) => [point]));
  expect(info.mock.calls).toEqual(points.map((point) => [{ event: "business_metric", ...point }]));
  recordMetric({ BUSINESS_METRICS: { writeDataPoint } }, "admitted");
  expect(info).toHaveBeenCalledTimes(3);
});

it("観測先が失敗しても販売処理に例外や元のエラー文を返さない", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  recordMetric(
    {
      BUSINESS_METRICS: {
        writeDataPoint() {
          throw new Error("private");
        },
      },
    },
    "held",
  );
  expect(log.mock.calls).toEqual([[{ event: "metric_write_failed", metric: "held" }]]);
});
