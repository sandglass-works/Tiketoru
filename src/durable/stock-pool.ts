import type { HoldRecord, HoldRequest, HoldState } from "../domain/inventory.ts";
import { InventoryObject } from "./inventory-object.ts";

type Stock = { capacity: number; held: number; sold: number; available: number };

/** @public 各分割が払い出せる枚数。寄せ直し先は同じ席種の分割 0 に固定する。 */
export class StockPool extends InventoryObject {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS pool(id INTEGER PRIMARY KEY CHECK(id = 1),
      initial INTEGER NOT NULL, capacity INTEGER NOT NULL, held INTEGER NOT NULL DEFAULT 0, sold INTEGER NOT NULL DEFAULT 0,
      CHECK(held >= 0 AND sold >= 0 AND capacity >= held + sold));
      CREATE TABLE IF NOT EXISTS outgoing(transferId TEXT PRIMARY KEY, total INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS sent_totals ON outgoing(total);
      CREATE TABLE IF NOT EXISTS incoming(source TEXT PRIMARY KEY, total INTEGER NOT NULL);`);
  }

  private initializeCapacity(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 0) throw new RangeError("初期容量には0以上の整数が必要です");
    this.sql.exec("INSERT OR IGNORE INTO pool(id, initial, capacity) VALUES(1, ?, ?)", capacity, capacity);
    if (this.sql.exec<{ initial: number }>("SELECT initial FROM pool").one().initial !== capacity)
      throw new Error("自由席の初期容量が一致しません");
  }

  initialize(capacity: number) {
    return this.transact(() => this.initializeCapacity(capacity));
  }

  private stock(): Stock {
    return this.sql.exec<Stock>("SELECT capacity, held, sold, capacity-held-sold AS available FROM pool").one();
  }

  /** 未使用の分割は初期容量のまま。点検のために容量を書き込まない。 */
  inspect(initial: number) {
    return this.transact(() => {
      const row = this.sql.exec<{ initial: number }>("SELECT initial FROM pool").toArray()[0];
      if (!row) return { held: 0, sold: 0, capacity: initial };
      if (row.initial !== initial) throw new Error("自由席の初期容量が一致しません");
      return this.stock();
    });
  }

  counts() {
    return this.transact(() => this.stock());
  }

  protected override adjustInventory(row: HoldRecord, before: HoldState | undefined) {
    const delta = (state: HoldState) => (Number(row.state === state) - Number(before === state)) * row.quantity;
    this.sql.exec("UPDATE pool SET held=held+?, sold=sold+? WHERE id=1", delta("held"), delta("sold"));
  }

  private reserveStock(request: HoldRequest, quantity: number, time: number, consolidated: boolean) {
    return this.reserve(request, String(quantity), quantity, this.stock().available, time, consolidated);
  }

  hold(request: HoldRequest, quantity: number) {
    return this.transact((time) => this.reserveStock(request, quantity, time, false).state);
  }

  /** 振り分け用の RPC。不足でも記録した期限を返し、次の分割にも同じ期限を引き継ぐ。 */
  tryPart(request: HoldRequest, quantity: number, initialCapacity: number, consolidated: boolean) {
    return this.transact((time) => {
      this.initializeCapacity(initialCapacity);
      return this.reserveStock(request, quantity, time, consolidated);
    });
  }

  /** 応答が消えても移送 ID ごとに減算は一度。累計により後の移送で未着分も回収できる。 */
  takeFree(transferId: string) {
    return this.transact(() => {
      const { total } = this.sql.exec<{ total: number }>("SELECT COALESCE(MAX(total),0) AS total FROM outgoing").one();
      const sent = this.sql.exec("SELECT 1 FROM outgoing WHERE transferId=?", transferId).toArray();
      if (sent.length) return total;
      const free = this.stock().available;
      this.sql.exec("INSERT INTO outgoing VALUES(?, ?)", transferId, total + free);
      this.sql.exec("UPDATE pool SET capacity=capacity-?", free);
      return total + free;
    });
  }

  receiveFree(source: string, total: number) {
    if (!source || !Number.isSafeInteger(total) || total < 0) throw new RangeError("移動元と累計枚数が必要です");
    return this.transact(() => {
      const previous =
        this.sql.exec<{ total: number }>("SELECT total FROM incoming WHERE source=?", source).toArray()[0]?.total ?? 0;
      if (total <= previous) return;
      this.stock(); // 初期化前に受領を記録すると、移送中の枚数が失われる。
      this.sql.exec("UPDATE pool SET capacity=capacity+?", total - previous);
      this.sql.exec(
        "INSERT INTO incoming VALUES(?, ?) ON CONFLICT(source) DO UPDATE SET total=excluded.total",
        source,
        total,
      );
    });
  }
}
