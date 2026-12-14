import { recordMetric, type MetricBindings } from "../domain/metrics.ts";
import type { QueuePhase } from "../domain/statuses.ts";
import { DurableObject, exports } from "cloudflare:workers";
import {
  ADMISSION_SECONDS,
  bucketOf,
  queueScore,
  SNAPSHOT_MAX_AGE,
  uniform,
  type IssueResult,
  type Band,
  type QueueSettings,
  type QueueEntry,
  type Rank,
  type Snapshot,
} from "../domain/queue.ts";
import { now } from "../lib/time.ts";

type Entry = Rank & {
  joined: number;
  until: number;
  phase: QueuePhase;
  jti: string | null;
  kid: string | null;
  issued: number | null;
};
type Grant = { revision: number; snapshot: Snapshot; tickets: string[]; window: number; quota: number };

/** @public 会員の整理券と割り当て済みの枠は同じ区画で更新する。 */
export class QueueShard extends DurableObject<MetricBindings> {
  private readonly sql = this.ctx.storage.sql;
  constructor(ctx: DurableObjectState, env: MetricBindings) {
    super(ctx, env);
    this.sql
      .exec(`CREATE TABLE IF NOT EXISTS entries(member TEXT PRIMARY KEY,ticket TEXT NOT NULL UNIQUE,score REAL NOT NULL,
      bucket INTEGER NOT NULL,joined INTEGER NOT NULL,phase TEXT NOT NULL,until INTEGER NOT NULL,
      jti TEXT UNIQUE,kid TEXT,issued INTEGER);
      CREATE INDEX IF NOT EXISTS waiting_order ON entries(phase,score,ticket);
      CREATE INDEX IF NOT EXISTS waiting_bands ON entries(phase,bucket);
      CREATE INDEX IF NOT EXISTS occupied_until ON entries(phase,until)`);
  }

  joined(member: string, key: string) {
    return this.ctx.storage.kv.get<QueueEntry>(JSON.stringify(["join", member, key])) ?? null;
  }

  async join(settings: QueueSettings, member: string, key: string) {
    if (!this.ctx.storage.kv.get("initialized")) {
      await exports.QueueCoordinator.getByName(settings.performance).initialize(settings);
      this.ctx.storage.kv.put("initialized", true);
    }
    return this.ctx.storage.transactionSync(() => {
      const saved = this.joined(member, key);
      if (saved) return saved;
      const time = now().getTime();
      const previous = this.sql.exec<Entry>("SELECT * FROM entries WHERE member=?", member).toArray()[0];
      const active = previous && (previous.phase === "waiting" || previous.until > time);
      const entry = active
        ? { ticket: previous.ticket, score: previous.score, joined: previous.joined, ends: settings.ends }
        : {
            ticket: crypto.randomUUID(),
            score: queueScore(time, settings.starts, uniform()),
            joined: time,
            ends: settings.ends,
          };
      if (!active)
        this.sql.exec(
          "INSERT OR REPLACE INTO entries(member,ticket,score,bucket,joined,phase,until) VALUES(?,?,?,?,?,'waiting',0)",
          member,
          entry.ticket,
          entry.score,
          bucketOf(entry.score),
          time,
        );
      this.ctx.storage.kv.put(JSON.stringify(["join", member, key]), entry);
      return entry;
    });
  }

  report() {
    const time = now().getTime();
    const bands = this.sql
      .exec<Band>("SELECT bucket,COUNT(*) AS count FROM entries WHERE phase='waiting' GROUP BY bucket")
      .toArray();
    const occupied = this.sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM entries WHERE phase IN ('reserved','admitted','consumed') AND until>?",
        time,
      )
      .one().count;
    const waitingIssue = this.sql
      .exec<{ count: number }>("SELECT COUNT(*) AS count FROM entries WHERE phase='reserved' AND until>?", time)
      .one().count;
    return { bands, occupied, waitingIssue };
  }
  candidates(bucket: number, limit: number) {
    return this.sql
      .exec<Rank>(
        "SELECT score,ticket FROM entries WHERE phase='waiting' AND bucket<=? ORDER BY score,ticket LIMIT ?",
        bucket,
        limit,
      )
      .toArray();
  }
  snapshot() {
    return this.ctx.storage.kv.get<Snapshot>("snapshot") ?? null;
  }
  apply({ revision, snapshot, tickets, window, quota }: Grant) {
    this.ctx.storage.transactionSync(() => {
      if ((this.ctx.storage.kv.get<number>("revision") ?? 0) >= revision) return;
      this.ctx.storage.kv.put("revision", revision);
      for (const ticket of tickets) {
        this.sql.exec(
          "UPDATE entries SET phase='reserved',until=? WHERE ticket=? AND phase='waiting'",
          snapshot.at + ADMISSION_SECONDS * 1000,
          ticket,
        );
      }
      if (this.ctx.storage.kv.get<number>("window") !== window) {
        this.ctx.storage.kv.put("window", window);
        this.ctx.storage.kv.put("availableIssues", quota);
      }
      this.ctx.storage.kv.put("snapshot", snapshot);
    });
  }

  admit(member: string, ticket: string, signingKid: string): IssueResult {
    const time = now().getTime();
    const snapshot = this.snapshot();
    if (!snapshot || time - snapshot.at > SNAPSHOT_MAX_AGE) return { state: "unavailable" };
    if (snapshot.state !== "waiting") return { state: snapshot.state };
    const entry = this.sql
      .exec<Entry>("SELECT * FROM entries WHERE member=? AND ticket=?", member, ticket)
      .toArray()[0];
    if (!entry || (entry.phase !== "waiting" && entry.until <= time)) return { state: "expired" };
    if (entry.phase === "waiting") return { state: "waiting" };
    const issued = entry.issued ?? Math.floor(time / 1000);
    const kid = entry.kid ?? signingKid;
    const jti = entry.jti ?? crypto.randomUUID();
    const expiresAt = (issued + ADMISSION_SECONDS) * 1000;
    if (entry.phase === "reserved") {
      const window = this.ctx.storage.kv.get<number>("window") ?? 0;
      const credits = this.ctx.storage.kv.get<number>("availableIssues") ?? 0;
      if (time < window || time >= window + 1000 || credits < 1) return { state: "waiting" };
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.kv.put("availableIssues", credits - 1);
        this.sql.exec(
          "UPDATE entries SET phase='admitted',jti=?,kid=?,issued=?,until=? WHERE ticket=?",
          jti,
          kid,
          issued,
          expiresAt,
          ticket,
        );
      });
      recordMetric(this.env, "admitted");
    }
    if (expiresAt <= time) return { state: "expired" };
    return { state: "admitted", issued, jti, kid, joined: entry.joined };
  }

  consumedUntil(member: string, jti: string, key: string) {
    return this.ctx.storage.kv.get<number>(JSON.stringify(["consumed", member, jti, key])) ?? null;
  }

  consume(member: string, jti: string, key: string, until: number) {
    const time = now().getTime();
    const saved = this.consumedUntil(member, jti, key);
    if (saved !== null) return { code: "started", until: saved } as const;
    const snapshot = this.snapshot();
    if (!snapshot || time - snapshot.at > SNAPSHOT_MAX_AGE || snapshot.state === "paused")
      return { code: "sale_paused" } as const;
    if (snapshot.state === "closed") return { code: "not_admitted" } as const;
    return this.ctx.storage.transactionSync(() => {
      const changed = this.sql
        .exec(
          "UPDATE entries SET phase='consumed',until=? WHERE member=? AND jti=? AND phase='admitted' AND until>? RETURNING ticket",
          until,
          member,
          jti,
          time,
        )
        .toArray();
      if (!changed.length) return { code: "not_admitted" } as const;
      this.ctx.storage.kv.put(JSON.stringify(["consumed", member, jti, key]), until);
      return { code: "started", until } as const;
    });
  }
  extend(member: string, jti: string, until: number) {
    return (
      this.sql
        .exec(
          "UPDATE entries SET until=MAX(until,?) WHERE member=? AND jti=? AND phase='consumed' AND until>? RETURNING member",
          until,
          member,
          jti,
          now().getTime(),
        )
        .toArray().length === 1
    );
  }
  finish(member: string, jti: string) {
    this.sql.exec(
      "UPDATE entries SET phase='finished',until=0 WHERE member=? AND jti=? AND phase='consumed'",
      member,
      jti,
    );
  }
}
