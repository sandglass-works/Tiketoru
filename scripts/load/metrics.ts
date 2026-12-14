import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { z } from "zod";

const point = z.object({
  metric: z.string(),
  type: z.literal("Point"),
  data: z.object({ value: z.number(), tags: z.record(z.string(), z.string()).default({}) }),
});
const outcome = z.enum(["ordered", "lost", "admitted", "limited", "unavailable"]);
export async function readMetrics(path: string) {
  const counts = { ordered: 0, lost: 0, admitted: 0, limited: 0, unavailable: 0 };
  const receipts = new Map<string, { seat: string; buyer: number }>();
  const timings = new Map<string, number[]>();
  const statuses: Record<string, number> = {};
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    const raw = z.object({ type: z.string() }).passthrough().parse(JSON.parse(line));
    if (
      raw.type !== "Point" ||
      !["trial_results", "http_req_duration", "confirmed_after_order_ms"].some((name) => raw["metric"] === name)
    )
      continue;
    const {
      metric,
      data: { value, tags },
    } = point.parse(raw);
    if (metric === "trial_results") {
      const kind = outcome.parse(tags["outcome"]);
      counts[kind] += value;
      if (kind === "ordered") {
        const id = z.uuid().parse(tags["orderId"]);
        if (receipts.has(id)) throw new Error("複数の購入で同じ注文が返りました");
        receipts.set(id, {
          seat: z.union([z.literal("general"), z.uuid()]).parse(tags["seat"]),
          buyer: z.coerce.number().int().nonnegative().parse(tags["buyer"]),
        });
      }
    }
    if (metric === "http_req_duration" || metric === "confirmed_after_order_ms") {
      const name = metric === "http_req_duration" ? z.string().parse(tags["name"]) : "注文から確定確認";
      const samples = timings.get(name) ?? [];
      samples.push(value);
      timings.set(name, samples);
      if (metric === "http_req_duration") {
        const key = name + " HTTP " + tags["status"];
        statuses[key] = (statuses[key] ?? 0) + 1;
      }
    }
  }
  const latency = Object.fromEntries(
    [...timings].map(([name, samples]) => {
      samples.sort((a, b) => a - b);
      const at = (p: number) => samples[Math.ceil(p * samples.length) - 1];
      return [name, { requests: samples.length, p50: at(0.5), p95: at(0.95), p99: at(0.99) }];
    }),
  );
  return { counts, receipts, latency, statuses };
}
