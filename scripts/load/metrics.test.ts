import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readMetrics } from "./metrics.ts";

it("k6 の受注記録と要求別の遅延・応答を読み、同じ注文の二重成功を拒否する", async () => {
  const dir = await mkdtemp(join(tmpdir(), "load-metrics-"));
  try {
    const file = join(dir, "points");
    const orderId = crypto.randomUUID(),
      seat = crypto.randomUUID();
    const row = (metric: string, value: number, tags: Record<string, string>) =>
      JSON.stringify({ type: "Point", metric, data: { value, tags } });
    const winner = row("trial_results", 1, { outcome: "ordered", seat, buyer: "0", orderId });
    const lines = [
      JSON.stringify({ type: "Metric", metric: "trial_results" }),
      winner,
      row("trial_results", 1, { outcome: "lost" }),
      row("http_req_duration", 5, { name: "仮押さえ", status: "409" }),
      row("http_req_duration", 1, { name: "仮押さえ", status: "201" }),
    ];
    await writeFile(file, lines.join("\n"));
    const result = await readMetrics(file);
    expect(result.counts).toMatchObject({ ordered: 1, lost: 1 });
    expect(result.receipts.get(orderId)).toEqual({ seat, buyer: 0 });
    expect(result.statuses).toEqual({ "仮押さえ HTTP 409": 1, "仮押さえ HTTP 201": 1 });
    expect(result.latency["仮押さえ"]).toEqual({ requests: 2, p50: 1, p95: 5, p99: 5 });
    await writeFile(file, [winner, winner].join("\n"));
    await expect(readMetrics(file)).rejects.toThrow("同じ注文");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
