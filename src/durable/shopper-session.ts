import { recordMetric, type MetricBindings } from "../domain/metrics.ts";
import { DurableObject, exports } from "cloudflare:workers";
import {
  HOLD_MS,
  SHOPPING_IDLE_MS,
  withinLimit,
  type HoldOutcome,
  type PurchaseCount,
  type Begin,
  type Admission,
  type SeatBlock,
  type Selection,
} from "../domain/shopping.ts";
import { shardName } from "../domain/queue.ts";
import { now } from "../lib/time.ts";
import { freeSeats, initializeSeats, changeSelection, remaining, reserveSelection } from "./shopping-inventory.ts";

type SavedHold = {
  holdId: string;
  expiresAt: number;
  target: string;
  outcome: string | null;
  part: number | null;
  active: number;
};

/** @public 日程と会員の組ごとに、外部 RPC を待っている間も次の更新を並べておく。 */
export class ShopperSession extends DurableObject<MetricBindings> {
  private readonly sql = this.ctx.storage.sql;
  private tail = Promise.resolve();
  constructor(ctx: DurableObjectState, env: MetricBindings) {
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

  private async recoverStart(key: string) {
    const row = this.sql
      .exec<{ expiresAt: number }>("SELECT expiresAt FROM admissions WHERE requestKey=?", key)
      .toArray()[0];
    if (row) return new Date(row.expiresAt).toISOString();
    // 区画での消費後に応答が途切れても、元の Cookie の期限に依らず同じ結果を復元できる。
    const pending = this.ctx.storage.kv.get<Admission>("start:" + key);
    if (!pending) return null;
    const until = await this.queueShard(pending).consumedUntil(pending.member, pending.jti, key);
    return until === null ? null : this.recordStart(key, pending, until);
  }

  started(key: string) {
    return this.enqueue(() => this.recoverStart(key));
  }

  private recordStart(key: string, token: Admission, until: number) {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO admissions VALUES(?,?,?)", token.jti, key, until);
      if (until > now().getTime()) {
        this.sql.exec("INSERT OR REPLACE INTO visits VALUES(1,?)", until);
        this.ctx.storage.kv.put("queueAdmission", token);
      }
      this.ctx.storage.kv.delete("start:" + key);
    });
    return new Date(until).toISOString();
  }

  start(key: string, token: Admission, paused: boolean): Promise<Begin> {
    return this.enqueue(async (): Promise<Begin> => {
      const saved = await this.recoverStart(key);
      if (saved) return { code: "started", expiresAt: saved };
      const time = now().getTime();
      if (token.expiresAt <= time || this.sql.exec("SELECT 1 FROM admissions WHERE jti=?", token.jti).toArray().length)
        return { code: "not_admitted" };
      if (paused) return { code: "sale_paused" };
      this.ctx.storage.kv.put("start:" + key, token);
      const result = await this.queueShard(token).consume(token.member, token.jti, key, time + SHOPPING_IDLE_MS);
      if (result.code !== "started") {
        this.ctx.storage.kv.delete("start:" + key);
        return { code: result.code };
      }
      return { code: "started", expiresAt: this.recordStart(key, token, result.until) };
    });
  }

  private queueShard(token: Admission) {
    return exports.QueueShard.getByName(shardName(token.performance, token.shard));
  }

  /** 注文の確定・取りやめは、その購入が消費した jti の枠だけを返す。 */
  finish(jti: string) {
    return this.enqueue(async () => {
      const token = this.ctx.storage.kv.get<Admission>("queueAdmission");
      if (!token || token.jti !== jti) return;
      this.sql.exec("DELETE FROM visits WHERE id=1");
      await this.queueShard(token).finish(token.member, jti);
      this.ctx.storage.kv.delete("queueAdmission");
    });
  }

  private async touch(time: number) {
    const active = this.sql.exec("SELECT 1 FROM visits WHERE id=1 AND idleUntil>?", time).toArray().length;
    if (!active) return false;
    const until = time + SHOPPING_IDLE_MS;
    const token = this.ctx.storage.kv.get<Admission>("queueAdmission");
    // 導入前に開始済みの購入も本人の無操作期限まで続けられる。
    if (token && !(await this.queueShard(token).extend(token.member, token.jti, until))) return false;
    this.sql.exec("UPDATE visits SET idleUntil=? WHERE id=1", until);
    return true;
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
    return this.enqueue(async () => {
      const row = this.byKey(key);
      if (row) return row.outcome === null ? null : (JSON.parse(row.outcome) as HoldOutcome);
      return (await this.touch(now().getTime())) ? null : { code: "not_admitted" };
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
            "SELECT holdId,quantity FROM reservations WHERE active IN (3,4) OR (active IN (1,2) AND expiresAt>?)",
            time,
          )
          .toArray();
        const denied = !(await this.touch(time))
          ? "not_admitted"
          : !withinLimit(count, active, quantity)
            ? "limit_exceeded"
            : null;
        const holdId = performanceId + "." + crypto.randomUUID();
        this.ctx.storage.transactionSync(() => {
          const token = this.ctx.storage.kv.get<Admission>("queueAdmission");
          if (!denied && token) {
            this.ctx.storage.kv.put("admission:" + holdId, token.jti);
            if (token.joined !== undefined) this.ctx.storage.kv.put("joined:" + holdId, token.joined);
          }
          this.sql.exec(
            "INSERT INTO reservations(requestKey,holdId,expiresAt,quantity,target,outcome,active) VALUES(?,?,?,?,?,?,?)",
            key,
            holdId,
            time + HOLD_MS,
            quantity,
            JSON.stringify(selection),
            denied ? JSON.stringify({ code: denied }) : null,
            denied ? 0 : 1,
          );
        });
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
      if (outcome.code !== "held") this.ctx.storage.kv.delete("joined:" + row.holdId);
      if (outcome.code === "held" || outcome.code === "seat_taken" || outcome.code === "sold_out")
        recordMetric(this.env, outcome.code);
      return outcome;
    });
  }

  private reservation(holdId: string) {
    return this.sql.exec<SavedHold>("SELECT * FROM reservations WHERE holdId=?", holdId).toArray()[0];
  }

  // active は 0=解放済み、1=仮押さえ、2=決済中、3=在庫確定を開始、4=発券済み。既存の 0/1 の行も読める。
  checkout(holdId: string) {
    return this.enqueue(async () => {
      const row = this.reservation(holdId);
      if (!row?.outcome || !row.active) return null;
      const held = JSON.parse(row.outcome) as HoldOutcome;
      if (held.code !== "held") return null;
      const until = Date.parse(held.expiresAt) + HOLD_MS;
      if (row.active < 3) {
        // 応答を失っても延長済みの枚数を数える。各区画は同じ期限で再実行できる。
        this.sql.exec("UPDATE reservations SET active=2,expiresAt=? WHERE holdId=?", until, holdId);
        if (!(await changeSelection(JSON.parse(row.target) as Selection, holdId, row.part, until))) {
          await this.releaseRow(row);
          return null;
        }
      }
      return { ...held, expiresAt: new Date(until).toISOString() };
    });
  }

  commit(holdId: string) {
    return this.enqueue(async () => {
      const row = this.reservation(holdId);
      if (!row || row.active < 2) return false;
      // 外部 RPC の前に記録する。期限を過ぎて再開しても売れた分を上限から落とさない。
      this.sql.exec("UPDATE reservations SET active=3 WHERE holdId=?", holdId);
      return changeSelection(JSON.parse(row.target) as Selection, holdId, row.part, "commit");
    });
  }

  private async releaseRow(row: SavedHold) {
    await changeSelection(JSON.parse(row.target) as Selection, row.holdId, row.part, "release");
    this.sql.exec("UPDATE reservations SET active=0 WHERE holdId=?", row.holdId);
    this.ctx.storage.kv.delete("joined:" + row.holdId);
  }

  ticketsIssued(holdId: string, notificationId: string, confirmedAt: number) {
    return this.enqueue(() => {
      const joined = this.ctx.storage.transactionSync(() => {
        const key = "issued:" + notificationId;
        if (this.ctx.storage.kv.get(key) === holdId) return;
        const row = this.reservation(holdId);
        if (!row) throw new Error("発券通知に対応する仮押さえが必要です");
        // 返金後に届いた通知で購入枠を復活させない。確定前に読まれた DB 枚数も withinLimit で補う。
        this.sql.exec("UPDATE reservations SET active=4 WHERE holdId=? AND active=3", holdId);
        this.ctx.storage.kv.put(key, holdId);
        const start = this.ctx.storage.kv.get<number>("joined:" + holdId);
        this.ctx.storage.kv.delete("joined:" + holdId);
        return start;
      });
      if (joined !== undefined) recordMetric(this.env, "join_to_confirm_ms", confirmedAt - joined);
    });
  }

  async finishOrder(holdId: string) {
    const key = "admission:" + holdId;
    // 導入前の仮押さえは入場元を特定できないため、枠の返却は元の無操作期限に任せる。
    const jti = this.ctx.storage.kv.get<string>(key);
    if (jti) {
      await this.finish(jti);
      this.ctx.storage.kv.delete(key);
    }
  }

  voidInventory(holdId: string) {
    return this.enqueue(async () => {
      const row = this.reservation(holdId);
      if (!row || !(await changeSelection(JSON.parse(row.target) as Selection, holdId, row.part, "void")))
        throw new Error("発券した席を解放できません");
      this.sql.exec("UPDATE reservations SET active=0 WHERE holdId=?", holdId);
    });
  }

  async closeOrder(holdId: string) {
    await this.enqueue(async () => {
      const row = this.reservation(holdId);
      if (row?.active) await this.releaseRow(row);
    });
    await this.finishOrder(holdId);
  }

  release(holdId: string) {
    return this.enqueue(async () => {
      const row = this.reservation(holdId);
      if (!row?.outcome || row.active > 1 || (JSON.parse(row.outcome) as HoldOutcome).code !== "held") return false;
      if (row.active) await this.releaseRow(row);
      return true;
    });
  }
}
