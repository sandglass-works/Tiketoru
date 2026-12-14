import { DurableObject } from "cloudflare:workers";
import {
  HOLD_MS,
  SHOPPING_IDLE_MS,
  withinLimit,
  type HoldOutcome,
  type PurchaseCount,
  type Begin,
  type SeatBlock,
  type Selection,
} from "../domain/shopping.ts";
import { now } from "../lib/time.ts";
import { freeSeats, initializeSeats, releaseSelection, remaining, reserveSelection } from "./shopping-inventory.ts";

type SavedHold = {
  holdId: string;
  expiresAt: number;
  target: string;
  outcome: string | null;
  part: number | null;
  active: number;
};

/** @public 日程と会員の組ごとに、外部 RPC を待っている間も次の更新を並べておく。 */
export class ShopperSession extends DurableObject {
  private readonly sql = this.ctx.storage.sql;
  private tail = Promise.resolve();
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS visits(id INTEGER PRIMARY KEY CHECK(id=1), idleUntil INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS admissions(jti TEXT PRIMARY KEY, requestKey TEXT UNIQUE, expiresAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS reservations(requestKey TEXT PRIMARY KEY, holdId TEXT UNIQUE NOT NULL, expiresAt INTEGER NOT NULL,
        quantity INTEGER NOT NULL, target TEXT NOT NULL, outcome TEXT, part INTEGER, active INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS active_holds ON reservations(expiresAt) WHERE active=1`);
  }

  private enqueue<T>(work: () => Promise<T> | T) {
    const result = this.tail.then(work);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  started(key: string) {
    const row = this.sql
      .exec<{ expiresAt: number }>("SELECT expiresAt FROM admissions WHERE requestKey=?", key)
      .toArray()[0];
    return row ? new Date(row.expiresAt).toISOString() : null;
  }

  start(key: string, token: { jti: string; expiresAt: number }, paused: boolean): Promise<Begin> {
    return this.enqueue(() =>
      this.ctx.storage.transactionSync((): Begin => {
        const saved = this.started(key);
        if (saved) return { code: "started", expiresAt: saved };
        const time = now().getTime();
        if (
          token.expiresAt <= time ||
          this.sql.exec("SELECT 1 FROM admissions WHERE jti=?", token.jti).toArray().length
        )
          return { code: "not_admitted" };
        if (paused) return { code: "sale_paused" };
        const until = time + SHOPPING_IDLE_MS;
        this.sql.exec("INSERT INTO admissions VALUES(?,?,?)", token.jti, key, until);
        this.sql.exec("INSERT OR REPLACE INTO visits VALUES(1,?)", until);
        return { code: "started", expiresAt: new Date(until).toISOString() };
      }),
    );
  }

  private touch(time: number) {
    return (
      this.sql
        .exec("UPDATE visits SET idleUntil=? WHERE id=1 AND idleUntil>? RETURNING id", time + SHOPPING_IDLE_MS, time)
        .toArray().length === 1
    );
  }
  visit() {
    return this.enqueue(() => this.touch(now().getTime()));
  }
  seats(blocks: SeatBlock[]) {
    return this.enqueue(async () => {
      await initializeSeats(blocks);
      return freeSeats(blocks.map((block) => block.name));
    });
  }
  sections(...args: Parameters<typeof remaining>) {
    return this.enqueue(() => remaining(...args));
  }

  private byKey(key: string) {
    return this.sql.exec<SavedHold>("SELECT * FROM reservations WHERE requestKey=?", key).toArray()[0];
  }

  /** DB から対象を引く前に入場を確かめる。受付済みの依頼は期限後も同じ処理を再開する。 */
  prepareHold(key: string): Promise<HoldOutcome | null> {
    return this.enqueue(() => {
      const row = this.byKey(key);
      if (row) return row.outcome === null ? null : (JSON.parse(row.outcome) as HoldOutcome);
      return this.touch(now().getTime()) ? null : { code: "not_admitted" };
    });
  }

  hold(
    key: string,
    performanceId: string,
    memberId: string,
    selection: Selection,
    initial: SeatBlock[],
    count: PurchaseCount,
  ): Promise<HoldOutcome> {
    return this.enqueue(async () => {
      let row = this.byKey(key);
      if (!row) {
        const time = now().getTime();
        const quantity = selection.kind === "general" ? selection.quantity : selection.items.length;
        const active = this.sql
          .exec<{ holdId: string; quantity: number }>(
            "SELECT holdId,quantity FROM reservations WHERE active=1 AND expiresAt>?",
            time,
          )
          .toArray();
        const denied = !this.touch(time)
          ? "not_admitted"
          : !withinLimit(count, active, quantity)
            ? "limit_exceeded"
            : null;
        this.sql.exec(
          "INSERT INTO reservations(requestKey,holdId,expiresAt,quantity,target,outcome,active) VALUES(?,?,?,?,?,?,?)",
          key,
          performanceId + "." + crypto.randomUUID(),
          time + HOLD_MS,
          quantity,
          JSON.stringify(selection),
          denied ? JSON.stringify({ code: denied }) : null,
          denied ? 0 : 1,
        );
        row = this.byKey(key);
      }
      if (!row) throw new Error("仮押さえの受付記録が必要です");
      if (row.outcome !== null) return JSON.parse(row.outcome) as HoldOutcome;
      const target = JSON.parse(row.target) as Selection;
      await initializeSeats(initial);
      const { outcome, part } = await reserveSelection(
        target,
        {
          memberId,
          holdId: row.holdId,
          expiresAt: row.expiresAt,
        },
        this.ctx.storage,
      );
      this.sql.exec(
        "UPDATE reservations SET outcome=?,part=?,active=? WHERE requestKey=?",
        JSON.stringify(outcome),
        part,
        outcome.code === "held" ? 1 : 0,
        key,
      );
      return outcome;
    });
  }

  release(holdId: string) {
    return this.enqueue(async () => {
      const row = this.sql.exec<SavedHold>("SELECT * FROM reservations WHERE holdId=?", holdId).toArray()[0];
      if (!row?.outcome || (JSON.parse(row.outcome) as HoldOutcome).code !== "held") return false;
      if (row.active) {
        await releaseSelection(JSON.parse(row.target) as Selection, holdId, row.part);
        this.sql.exec("UPDATE reservations SET active=0 WHERE holdId=?", holdId);
      }
      return true;
    });
  }
}
