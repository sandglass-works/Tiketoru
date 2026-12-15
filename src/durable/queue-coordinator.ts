import { DurableObject, exports } from "cloudflare:workers";
import { withDatabase } from "../db/connection.ts";
import { generalTypes, sectionSizes } from "../db/shopping.ts";
import {
  advanceFrontier,
  issueQuotas,
  mergeBands,
  planFrontier,
  QUEUE_SHARDS,
  queueState,
  shardName,
  type QueueSettings,
  type SaleStatus,
  type Snapshot,
} from "../domain/queue.ts";
import { now } from "../lib/time.ts";
import { canRestore } from "../domain/recovery.ts";
import { recoveryChecks } from "./recovery.ts";
import { restoreSeatInventory } from "./restore-inventory.ts";
import { remaining } from "./shopping-inventory.ts";

type Round = {
  revision: number;
  snapshot: Snapshot;
  tickets: string[][];
  window: number;
  quotas: number[];
  rotation: number;
};
type Layout = { groups: Awaited<ReturnType<typeof sectionSizes>>; types: Awaited<ReturnType<typeof generalTypes>> };

/** @public 日程全体の境界と、各区画に渡す整理券を配布前に記録する。 */
export class QueueCoordinator extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql;
  private tail = Promise.resolve();
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS round(id INTEGER PRIMARY KEY CHECK(id=1), plan TEXT NOT NULL, delivered INTEGER NOT NULL)",
    );
  }
  private serialize<T>(work: () => Promise<T>) {
    const result = this.tail.then(work);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  initialize(config: QueueSettings) {
    return this.serialize(async () => {
      if (!this.ctx.storage.kv.get("settings")) this.ctx.storage.kv.put("settings", config);
      if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now().getTime() + 100);
    });
  }

  /** 運営操作の応答までに全区画へ停止・再開を反映する。 */
  setStatus(status: Exclude<SaleStatus, "scheduled">, revision?: number) {
    return this.serialize(async () => {
      const config = this.settings();
      if (revision !== undefined && revision <= (this.ctx.storage.kv.get<number>("saleRevision") ?? 0)) return;
      if (
        status !== "closed" &&
        revision === undefined &&
        (config.status === "closed" || now().getTime() >= config.ends)
      )
        throw new Error("終了した日程の販売は再開できません");
      this.ctx.storage.kv.put("settings", { ...config, status });
      await this.tick();
      // 全区画に届く前の失敗は、同じ版で再実行する。
      if (revision !== undefined) this.ctx.storage.kv.put("saleRevision", revision);
    });
  }

  saleState() {
    return {
      status: this.ctx.storage.kv.get<QueueSettings>("settings")?.status ?? null,
      revision: this.ctx.storage.kv.get<number>("saleRevision") ?? 0,
    };
  }

  /** 停止・再開と同じ列で処理し、再開が先に届いたら写し直さない。 */
  restoreSeats(revision: number, requestId: string) {
    return this.serialize(async () => {
      const marker = "restored:" + requestId;
      if (this.ctx.storage.kv.get(marker)) return true;
      const state = this.saleState();
      if (state.revision !== revision || !state.status) return false;
      const connection = this.env.HYPERDRIVE?.connectionString;
      if (!connection) throw new Error("復元対象の DB が必要です");
      const performance = this.settings().performance;
      return withDatabase(connection, async (db) => {
        const checks = await recoveryChecks(db, performance, state);
        if (!checks || !canRestore(checks)) return false;
        await restoreSeatInventory(db, performance);
        this.ctx.storage.kv.put(marker, true);
        return true;
      });
    });
  }

  private settings() {
    const config = this.ctx.storage.kv.get<QueueSettings>("settings");
    if (!config) throw new Error("待合室の日程設定が必要です");
    return config;
  }
  private async soldOut(performance: string) {
    let layout = this.ctx.storage.kv.get<Layout>("layout");
    if (!layout) {
      const connection = this.env.HYPERDRIVE?.connectionString;
      if (!connection) throw new Error("日程の在庫構成を取得できません");
      layout = await withDatabase(connection, async (db) => ({
        groups: await sectionSizes(db, performance),
        types: await generalTypes(db, performance),
      }));
      this.ctx.storage.kv.put("layout", layout);
    }
    const { sections, general } = await remaining(performance, layout.groups, layout.types);
    return [...sections, ...general].every((row) => row.available === 0);
  }

  override alarm() {
    return this.serialize(() => this.tick());
  }

  private async tick() {
    const config = this.settings();
    const shards = Array.from({ length: QUEUE_SHARDS }, (_, index) =>
      exports.QueueShard.getByName(shardName(config.performance, index)),
    );
    const distribute = async (round: Round) => {
      await Promise.all(
        shards.map((s, i) =>
          s.apply({
            revision: round.revision,
            snapshot: round.snapshot,
            tickets: round.tickets[i] ?? [],
            window: round.window,
            quota: round.quotas[i] ?? 0,
          }),
        ),
      );
      this.sql.exec("UPDATE round SET delivered=1 WHERE id=1");
    };
    // 途中で落ちた回を全区画で確認できるまで、次の枠を再計算しない。
    const last = this.sql.exec<{ plan: string; delivered: number }>("SELECT plan,delivered FROM round").toArray()[0];
    const previous = last ? (JSON.parse(last.plan) as Round) : undefined;
    let closed = false;
    const nextTick = now().getTime() + 1000;
    try {
      if (previous && !last?.delivered) await distribute(previous);
      const time = now().getTime();
      const reports = await Promise.all(shards.map((s) => s.report()));
      const bands = mergeBands(reports.map((r) => r.bands));
      let state = queueState(config, time, false);
      if (state === "waiting" && (await this.soldOut(config.performance))) state = "sold_out";
      // 初回と再開時には停止期間を入場予算に積み上げない。
      const lastAllocation = this.ctx.storage.kv.get<number>("lastAllocation") ?? time - 1000;
      const elapsed = previous?.snapshot.state === "waiting" ? time - lastAllocation : 1000;
      const { limit, lastBucket } = planFrontier(
        config,
        elapsed,
        reports.reduce((sum, r) => sum + r.occupied, 0),
        bands,
      );
      const candidates =
        state === "waiting" && limit > 0
          ? await Promise.all(
              shards.map(async (s, i) =>
                reports[i]?.bands.some((b) => b.bucket <= lastBucket)
                  ? (await s.candidates(lastBucket, limit)).map((rank) => ({ ...rank, shard: i }))
                  : [],
              ),
            )
          : [];
      const { tickets, frontier, waiting, count } = advanceFrontier(
        previous?.snapshot.frontier ?? null,
        candidates.flat(),
        limit,
        bands,
      );
      const plannedAt = now().getTime();
      const newWindow = !previous || plannedAt >= previous.window + 1000;
      const rotation = newWindow ? ((previous?.rotation ?? -1) + 1) % QUEUE_SHARDS : previous.rotation;
      const window = newWindow ? plannedAt : previous.window;
      const quotas = newWindow
        ? issueQuotas(
            reports.map((r, i) => r.waitingIssue + (tickets[i]?.length ?? 0)),
            config.rate,
            rotation,
          )
        : previous.quotas;
      const round: Round = {
        revision: (previous?.revision ?? 0) + 1,
        snapshot: { at: time, state, frontier, bands: waiting, rate: config.rate },
        tickets,
        window,
        quotas,
        rotation,
      };
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("INSERT OR REPLACE INTO round VALUES(1,?,0)", JSON.stringify(round));
        if (elapsed >= 1000 || count || state !== "waiting") this.ctx.storage.kv.put("lastAllocation", time);
      });
      await distribute(round);
      closed = state === "closed";
    } finally {
      if (!closed) await this.ctx.storage.setAlarm(nextTick);
    }
  }
}
