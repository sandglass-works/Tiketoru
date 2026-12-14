type Count = "admitted" | "held" | "seat_taken" | "sold_out" | "confirmed" | "refunded";
type Measurement =
  [name: Count] | [name: "join_to_confirm_ms" | "unresolved_orders" | "inventory_mismatches", value: number];

export interface MetricBindings {
  BUSINESS_METRICS?: { writeDataPoint(point: { blobs: string[]; doubles: number[]; indexes: string[] }): void };
  LOCAL_METRICS_LOG?: boolean;
}

/** 配列の列順はデータセットの形式。個人を示す値は引数に取らない。 */
export function recordMetric(env: MetricBindings, ...[name, value = 1]: Measurement) {
  if (!Number.isFinite(value) || value < 0) return;
  const point = { indexes: [name], blobs: [name], doubles: [value] };
  try {
    env.BUSINESS_METRICS?.writeDataPoint(point);
    if (env.LOCAL_METRICS_LOG) console.info({ event: "business_metric", ...point });
  } catch {
    // 観測先の障害で、成立した仮押さえや注文を再試行させない。
    console.error({ event: "metric_write_failed", metric: name });
  }
}
