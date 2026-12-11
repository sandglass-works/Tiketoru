import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { ORDER_STATUSES } from "../../src/domain/statuses.ts";
import { isAllowed } from "../../src/lib/collections.ts";
import { withPeer } from "./postgres.ts";
import { dbTest } from "./fixture.ts";
import { sale } from "./sale.ts";

dbTest("使用済みの指定席も重複を拒み、無効化後は同じ席を発券できる", async ({ db }) => {
  const { newItem, performanceId, seatId, userId } = await sale(db);
  const insert = "INSERT INTO tickets (order_item_id,performance_id,seat_id,user_id,status) VALUES ($1,$2,$3,$4,$5)";
  const first = await newItem(),
    next = await newItem();
  const issue = (item: string) => db.query(insert, [item, performanceId, seatId, userId, "valid"]);
  await issue(first);
  for (const status of ["valid", "used"]) {
    await db.query("UPDATE tickets SET status = $1 WHERE order_item_id = $2", [status, first]);
    await expect(issue(next)).rejects.toMatchObject({ code: "23505", constraint: "tickets_active_seat" });
  }
  await db.query("UPDATE tickets SET status = 'void' WHERE order_item_id = $1", [first]);
  expect((await issue(next)).rowCount).toBe(1);
});

dbTest("自由席は残数まで確定でき、上限を超える直接更新と NULL によるすり抜けを拒む", async ({ db }) => {
  const { performanceId } = await sale(db);
  const type = randomUUID();
  const insert =
    "INSERT INTO ticket_types (id,performance_id,kind,price_yen,quota,sold) VALUES ($1,$2,'general',1000,$3,$4)";
  for (const [quota, sold] of [
    [null, 0],
    [2, null],
    [0, 1],
  ]) {
    await expect(db.query(insert, [type, performanceId, quota, sold])).rejects.toMatchObject({
      code: "23514",
      constraint: "ticket_stock",
    });
  }
  await db.query(insert, [type, performanceId, 1, 0]);
  const buy = () => db.query("UPDATE ticket_types SET sold = sold + 1 WHERE id = $1 AND sold + 1 <= quota", [type]);
  expect((await buy()).rowCount).toBe(1);
  expect((await buy()).rowCount).toBe(0);
  await expect(db.query("UPDATE ticket_types SET sold = 2 WHERE id = $1", [type])).rejects.toMatchObject({
    code: "23514",
    constraint: "ticket_stock",
  });
});

dbTest("会員ごとの枚数は初回と追加購入の両方で公演の上限まで", async ({ db }) => {
  const { userId, performanceId } = await sale(db);
  const buy = (quantity: number) =>
    db.query(
      `
    INSERT INTO account_purchases (user_id,performance_id,quantity)
    SELECT $1,id,$3 FROM performances WHERE id = $2 AND $3 BETWEEN 1 AND per_account_limit
    ON CONFLICT (user_id,performance_id) DO UPDATE SET quantity = account_purchases.quantity + EXCLUDED.quantity
    WHERE account_purchases.quantity + EXCLUDED.quantity <= (SELECT per_account_limit FROM performances WHERE id = $2)
    RETURNING quantity`,
      [userId, performanceId, quantity],
    );
  expect((await buy(3)).rowCount).toBe(0);
  expect((await buy(1)).rows).toEqual([{ quantity: 1 }]);
  expect((await buy(1)).rows).toEqual([{ quantity: 2 }]);
  expect((await buy(1)).rowCount).toBe(0);
});

dbTest("同じ仮押さえからの注文、未知の状態、古い状態からの遷移を拒む", async ({ db }) => {
  const { orderId } = await sale(db);
  await expect(
    db.query(
      `INSERT INTO orders (user_id,performance_id,hold_id,status,total_yen,expires_at)
    SELECT user_id,performance_id,hold_id,status,total_yen,expires_at FROM orders WHERE id = $1`,
      [orderId],
    ),
  ).rejects.toMatchObject({ code: "23505", constraint: "orders_hold_id_unique" });
  for (const status of ORDER_STATUSES) {
    expect((await db.query("UPDATE orders SET status=$2 WHERE id=$1", [orderId, status])).rowCount).toBe(1);
  }
  await db.query("UPDATE orders SET status='pending_payment' WHERE id=$1", [orderId]);
  expect(isAllowed(ORDER_STATUSES, "typo")).toBe(false);
  await expect(db.query("UPDATE orders SET status='typo' WHERE id=$1", [orderId])).rejects.toMatchObject({
    code: "23514",
    constraint: "order_status",
  });
  const confirm = () =>
    db.query("UPDATE orders SET status='confirmed', version=version+1 WHERE id=$1 AND status='pending_payment'", [
      orderId,
    ]);
  expect((await confirm()).rowCount).toBe(1);
  expect((await confirm()).rowCount).toBe(0);
});

dbTest("別々の取引で同じ席を確定しても、発券に成功するのは1件", async ({ db }) => {
  const { newItem, performanceId, seatId, userId } = await sale(db);
  const first = await newItem(),
    second = await newItem();
  const insert =
    "INSERT INTO tickets (order_item_id,performance_id,seat_id,user_id,status) VALUES ($1,$2,$3,$4,'valid')";
  await withPeer(db, async (peer) => {
    await db.query("BEGIN");
    try {
      await db.query(insert, [first, performanceId, seatId, userId]);
      const otherTicket = expect(peer.query(insert, [second, performanceId, seatId, userId])).rejects.toMatchObject({
        code: "23505",
        constraint: "tickets_active_seat",
      });
      await db.query("COMMIT");
      await otherTicket;
    } finally {
      // コミットより前の失敗でもロックを解放する。
      if (db.getTransactionStatus() === "T" || db.getTransactionStatus() === "E") await db.query("ROLLBACK");
    }
  });
  const issued = await db.query("SELECT order_item_id FROM tickets WHERE performance_id=$1 AND seat_id=$2", [
    performanceId,
    seatId,
  ]);
  expect(issued.rows).toEqual([{ order_item_id: first }]);
});
