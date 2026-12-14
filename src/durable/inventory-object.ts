import { DurableObject } from "cloudflare:workers";
import {
  decideHold,
  nextHoldState,
  type HoldAction,
  type HoldRecord,
  type HoldRequest,
  type HoldState,
} from "../domain/inventory.ts";
import { now } from "../lib/time.ts";

/** 各 DO の同じ SQLite に仮押さえの履歴と在庫を置く。期限処理も同じトランザクションに参加する。 */
export abstract class InventoryObject extends DurableObject {
  protected readonly sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS holds(
      holdId TEXT PRIMARY KEY, memberId TEXT NOT NULL, target TEXT NOT NULL, quantity INTEGER NOT NULL,
      expiresAt INTEGER NOT NULL, state TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS due_holds ON holds(expiresAt) WHERE state = 'held';`);
  }

  protected abstract adjustInventory(row: HoldRecord, before: HoldState | undefined): void;

  private earliest() {
    return this.sql
      .exec<{ deadline: number | null }>("SELECT MIN(expiresAt) AS deadline FROM holds WHERE state = 'held'")
      .one().deadline;
  }

  protected async transact<T>(work: (time: number) => T, alarmFired = false): Promise<T> {
    const storage = this.ctx.storage;
    const { result, before, after } = storage.transactionSync(() => {
      const time = now().getTime();
      const before = this.earliest();
      if (before !== null && before <= time) {
        const due = this.sql
          .exec<HoldRecord>("SELECT * FROM holds WHERE state = 'held' AND expiresAt <= ?", time)
          .toArray();
        for (const row of due) this.save({ ...row, state: "expired" }, row.state);
      }
      return { result: work(time), before, after: this.earliest() };
    });
    // 非同期のアラーム API は同期トランザクションから戻った直後、他の I/O を挟まず呼ぶ。
    if (alarmFired || before !== after) {
      if (after !== null) await storage.setAlarm(after);
      else await storage.deleteAlarm();
    }
    return result;
  }

  override async alarm(): Promise<void> {
    await this.transact(() => undefined, true);
  }

  private record(id: string) {
    return this.sql.exec<HoldRecord>("SELECT * FROM holds WHERE holdId = ?", id).toArray()[0];
  }

  protected save(row: HoldRecord, before: HoldState | undefined) {
    this.sql.exec(
      `INSERT INTO holds(holdId, memberId, target, quantity, expiresAt, state) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(holdId) DO UPDATE SET memberId=excluded.memberId, target=excluded.target, quantity=excluded.quantity,
        expiresAt=excluded.expiresAt, state=excluded.state`,
      row.holdId,
      row.memberId,
      row.target,
      row.quantity,
      row.expiresAt,
      row.state,
    );
    if (row.state !== before) this.adjustInventory(row, before);
  }

  protected reserve(
    request: HoldRequest,
    target: string,
    quantity: number,
    available: number,
    time: number,
    consolidated = false,
  ) {
    const previous = this.record(request.holdId);
    const state = decideHold(previous, request, target, quantity, available, time, consolidated);
    if (state !== "conflict" && state !== previous?.state) {
      this.save(
        { ...request, expiresAt: previous?.expiresAt ?? request.expiresAt, target, quantity, state },
        previous?.state,
      );
    }
    return { state, expiresAt: previous?.expiresAt ?? request.expiresAt };
  }

  private change(id: string, action: HoldAction, until?: number) {
    return this.transact((time) => {
      const row = this.record(id);
      if (!row) return false;
      const state = nextHoldState(row, action, time);
      if (state === null) return false;
      if (until !== undefined && (!Number.isSafeInteger(until) || until <= time)) return false;
      const expiresAt = Math.max(row.expiresAt, until ?? row.expiresAt);
      if (state !== row.state || expiresAt !== row.expiresAt) this.save({ ...row, expiresAt, state }, row.state);
      return true;
    });
  }

  extend(id: string, expiresAt: number) {
    return this.change(id, "extend", expiresAt);
  }
  commit(id: string) {
    return this.change(id, "commit");
  }
  release(id: string) {
    return this.change(id, "release");
  }
  void(id: string) {
    return this.change(id, "void");
  }
}
