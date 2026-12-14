import type { PUBLIC_PERFORMANCE_STATUSES, QueueState } from "./statuses.ts";

export const QUEUE_SHARDS = 32;
export const ADMISSION_SECONDS = 300;
export const OPEN_BEFORE_MS = 30 * 60_000;
export const SNAPSHOT_MAX_AGE = 10_000;
export type SaleStatus = (typeof PUBLIC_PERFORMANCE_STATUSES)[number];
export type QueueSettings = {
  performance: string;
  starts: number;
  ends: number;
  rate: number;
  maximum: number;
  status: SaleStatus;
};
export type Rank = { score: number; ticket: string };
export type Band = { bucket: number; count: number };
export type Snapshot = {
  at: number;
  state: Exclude<QueueState, "admitted">;
  frontier: Rank | null;
  bands: Band[];
  rate: number;
};

export async function shardIndex(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return new DataView(digest).getUint32(0) % QUEUE_SHARDS;
}
export function shardName(performance: string, shard: number) {
  return JSON.stringify([performance, shard]);
}
export function uniform() {
  const value = new Uint32Array(1);
  crypto.getRandomValues(value);
  return new DataView(value.buffer).getUint32(0) / 2 ** 32;
}
export function queueScore(time: number, starts: number, fraction: number) {
  return time < starts ? fraction : 1 + (time - starts + fraction) / 1000;
}
function bucketPosition(score: number) {
  return score < 1 ? score * 1024 : 1024 + (score - 1);
}
export function bucketOf(score: number) {
  return Math.floor(bucketPosition(score));
}
export function compareRank(a: Rank, b: Rank) {
  if (a.score !== b.score) return a.score - b.score;
  if (a.ticket === b.ticket) return 0;
  return a.ticket < b.ticket ? -1 : 1;
}
export function queueState(config: QueueSettings, time: number, soldOut: boolean): Snapshot["state"] {
  if (time >= config.ends || config.status === "closed") return "closed";
  if (config.status === "paused") return "paused";
  if (time < config.starts) return "before_sale";
  return soldOut ? "sold_out" : "waiting";
}

export function mergeBands(reports: Band[][]): Band[] {
  const counts = new Map<number, number>();
  for (const report of reports) {
    for (const { bucket, count } of report) counts.set(bucket, (counts.get(bucket) ?? 0) + count);
  }
  return Array.from(counts, ([bucket, count]) => ({ bucket, count })).sort((a, b) => a.bucket - b.bucket);
}

/** 境界の区間内では候補の実際の順位で切る。分布の近似誤差で余分に入れない。 */
export function planFrontier(config: QueueSettings, elapsedMs: number, occupied: number, bands: Band[]) {
  const slots = Math.max(0, Math.min(Math.floor((config.rate * elapsedMs) / 1000), config.maximum - occupied));
  let count = 0;
  let lastBucket = -1;
  for (const band of bands) {
    if (count >= slots) break;
    count += band.count;
    lastBucket = band.bucket;
  }
  return { limit: Math.min(slots, count), lastBucket };
}

export function advanceFrontier(
  previous: Rank | null,
  candidates: (Rank & { shard: number })[],
  limit: number,
  bands: Band[],
) {
  const selected = candidates.toSorted(compareRank).slice(0, limit);
  const last = selected.at(-1);
  const frontier =
    last && (!previous || compareRank(last, previous) > 0) ? { score: last.score, ticket: last.ticket } : previous;
  const tickets = Array.from({ length: QUEUE_SHARDS }, () => new Array<string>());
  const counts = new Map(bands.map((band) => [band.bucket, band.count]));
  for (const entry of selected) {
    const group = tickets[entry.shard];
    if (!group) throw new RangeError("割当先の区画が必要です");
    group.push(entry.ticket);
    const bucket = bucketOf(entry.score);
    counts.set(bucket, Math.max(0, (counts.get(bucket) ?? 0) - 1));
  }
  const waiting = bands.flatMap(({ bucket }) => {
    const count = counts.get(bucket) ?? 0;
    return count ? [{ bucket, count }] : [];
  });
  return { frontier, tickets, waiting, count: selected.length };
}

export function waitEstimate(snapshot: Snapshot, score: number, fraction: number) {
  const position = bucketPosition(score);
  const bucket = Math.floor(position);
  const front = snapshot.frontier && bucketPosition(snapshot.frontier.score);
  const lower = front !== null && Math.floor(front) === bucket ? front - bucket : 0;
  const share = Math.max(0, (position - bucket - lower) / (1 - lower));
  const ahead = Math.floor(
    snapshot.bands.reduce(
      (sum, band) => sum + band.count * (band.bucket < bucket ? 1 : band.bucket === bucket ? share : 0),
      0,
    ),
  );
  const etaSeconds = Math.ceil(ahead / snapshot.rate);
  return { ahead, etaSeconds, pollAfterMs: Math.round((etaSeconds > 30 ? 30000 : 5000) * (0.8 + 0.4 * fraction)) };
}

export type IssueResult =
  | { state: "admitted"; joined: number; issued: number; jti: string; kid: string }
  | { state: Snapshot["state"] | "expired" | "unavailable" };
export type QueueEntry = Rank & { joined: number; ends: number };
export interface QueueAccess {
  snapshot(): Promise<Snapshot | null>;
  joined(member: string, key: string): Promise<QueueEntry | null>;
  join(settings: QueueSettings, member: string, key: string): Promise<QueueEntry>;
  admit(member: string, ticket: string, kid: string): Promise<IssueResult>;
}

/** 既に境界を通った人の遅い問い合わせにも、その秒の発行上限を適用する。 */
export function issueQuotas(demand: number[], rate: number, start: number) {
  const quotas = demand.map(() => 0);
  const order = demand.map((_, i) => (start + i) % demand.length);
  let remaining = rate;
  while (remaining > 0) {
    const available = order.filter((i) => (demand[i] ?? 0) > (quotas[i] ?? 0));
    if (!available.length) break;
    const share = Math.max(1, Math.floor(remaining / available.length));
    for (const i of available) {
      const given = Math.min(remaining, share, (demand[i] ?? 0) - (quotas[i] ?? 0));
      quotas[i] = (quotas[i] ?? 0) + given;
      remaining -= given;
    }
  }
  return quotas;
}
