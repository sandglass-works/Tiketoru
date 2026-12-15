import { MAX_SECTION_SEATS } from "../domain/inventory-layout.ts";
import type { HoldRecord, HoldRequest, HoldState, SoldSeat } from "../domain/inventory.ts";
import { InventoryObject } from "./inventory-object.ts";

function seatTarget(ids: readonly string[]) {
  if (ids.length === 0 || ids.length > MAX_SECTION_SEATS || new Set(ids).size !== ids.length || ids.includes("")) {
    throw new RangeError("区画内の異なる座席 ID が必要です");
  }
  return JSON.stringify(ids.toSorted());
}

/** @public 指定席の区画ごとに cf が起動する。 */
export class SeatSection extends InventoryObject {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS seats(id TEXT PRIMARY KEY, holdId TEXT);
      CREATE INDEX IF NOT EXISTS seats_by_hold ON seats(holdId)`);
  }

  private initializeSeats(ids: string[]) {
    const target = seatTarget(ids);
    const count = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM seats").one().n;
    if (count === 0) {
      this.sql.exec("INSERT INTO seats(id) SELECT value FROM json_each(?)", target);
    } else if (
      count !== ids.length ||
      this.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM seats WHERE id IN (SELECT value FROM json_each(?))", target)
        .one().n !== count
    ) {
      throw new Error("初期割り当てと区画の席が一致しません");
    }
  }

  initialize(ids: string[]) {
    return this.transact(() => this.initializeSeats(ids));
  }

  protected override adjustInventory(row: HoldRecord, before: HoldState | undefined) {
    if (row.state === "held" || row.state === "sold") {
      if (before === "held") return;
      const changed = this.sql.exec(
        "UPDATE seats SET holdId = ? WHERE holdId IS NULL AND id IN (SELECT value FROM json_each(?)) RETURNING id",
        row.holdId,
        row.target,
      );
      if (changed.toArray().length !== row.quantity)
        throw new Error("対象の席が区画に無いか、既に割り当てられています");
    } else if (before === "held" || before === "sold") {
      this.sql.exec("UPDATE seats SET holdId = NULL WHERE holdId = ?", row.holdId);
    }
  }

  async hold(request: HoldRequest, ids: string[]) {
    return (await this.trySeats(request, ids)).state;
  }

  /** 競合した席は判定した瞬間に記録する。次の照会までに相手が解放しても理由を再現できる。 */
  trySeats(request: HoldRequest, ids: string[]) {
    const target = seatTarget(ids);
    return this.transact((time) => {
      const free = new Set(
        this.sql
          .exec<{ id: string }>(
            "SELECT id FROM seats WHERE holdId IS NULL AND id IN (SELECT value FROM json_each(?))",
            target,
          )
          .toArray()
          .map((row) => row.id),
      );
      const { state } = this.reserve(request, target, ids.length, free.size, time);
      if (state !== "unavailable") return { state, unavailableSeats: [] };
      const key = "unavailable:" + request.holdId;
      const previous = this.ctx.storage.kv.get<string[]>(key);
      if (previous) return { state, unavailableSeats: previous };
      const unavailableSeats = ids.filter((id) => !free.has(id));
      this.ctx.storage.kv.put(key, unavailableSeats);
      return { state, unavailableSeats };
    });
  }

  heldCount() {
    return this.transact(
      () =>
        this.sql.exec<{ n: number }>("SELECT COALESCE(SUM(quantity), 0) AS n FROM holds WHERE state='held'").one().n,
    );
  }

  occupiedCount() {
    return this.transact(
      () => this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM seats WHERE holdId IS NOT NULL").one().n,
    );
  }

  available() {
    return this.transact(() =>
      this.sql
        .exec<{ id: string }>("SELECT id FROM seats WHERE holdId IS NULL ORDER BY id")
        .toArray()
        .map((row) => row.id),
    );
  }

  sold() {
    return this.transact(() =>
      this.sql
        .exec<{ seatId: string; holdId: string; memberId: string }>(
          "SELECT s.id AS seatId, h.holdId, h.memberId FROM seats s JOIN holds h USING(holdId) WHERE h.state = 'sold' ORDER BY s.id",
        )
        .toArray(),
    );
  }

  /** 販売と確定を止めた区画に、DB の valid・used の全件を適用する。 */
  restore(ids: string[], sold: SoldSeat[]) {
    return this.transact(() => {
      this.initializeSeats(ids);
      this.sql.exec("UPDATE seats SET holdId = NULL WHERE holdId IS NOT NULL");
      this.sql.exec(
        "UPDATE holds SET state = CASE state WHEN 'sold' THEN 'void' ELSE 'released' END WHERE state IN ('held', 'sold')",
      );
      const byHold = new Map<string, SoldSeat[]>();
      for (const seat of sold) {
        const group = byHold.get(seat.holdId);
        if (group) group.push(seat);
        else byHold.set(seat.holdId, [seat]);
      }
      for (const [holdId, rows] of byHold) {
        const first = rows[0];
        if (!first || !holdId || !first.memberId || rows.some((row) => row.memberId !== first.memberId)) {
          throw new Error("販売済みの仮押さえと会員が一致しません");
        }
        this.save(
          {
            holdId,
            memberId: first.memberId,
            target: seatTarget(rows.map((row) => row.seatId)),
            quantity: rows.length,
            expiresAt: 0,
            state: "sold",
          },
          undefined,
        );
      }
    });
  }
}
