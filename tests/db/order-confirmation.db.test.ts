import { purchaseCount } from "../../src/db/shopping.ts";
import { refundOrder } from "../../src/db/staff-operations.ts";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq, sql } from "drizzle-orm";
import type { Client } from "pg";
import { expect } from "vitest";
import { observePayment, recordEvent } from "../../src/db/payment-events.ts";
import { finishRefund } from "../../src/db/refunds.ts";
import { settle } from "../../src/db/confirm.ts";
import { notification, finishNotification } from "../../src/db/outbox.ts";
import { accountPurchases, orders, tickets } from "../../src/db/schema/sales.ts";
import { outbox, payments, refunds } from "../../src/db/schema/settlement.ts";
import { dbTest } from "./fixture.ts";
import { sale } from "./sale.ts";

async function fixture(client: Client) {
  const db = drizzle(client);
  const { orderId, userId, performanceId, newItem } = await sale(client);
  await newItem();
  const paymentId = crypto.randomUUID();
  const success = {
    paymentId,
    amountYen: 1000,
    status: "succeeded" as const,
    providerPaymentId: "mock-" + paymentId,
    providerEventId: crypto.randomUUID(),
  };
  await db.insert(payments).values({
    id: paymentId,
    orderId,
    provider: "mock",
    idempotencyKey: paymentId,
    amountYen: 1000,
    status: "created",
  });
  const confirm = (committed = true) => settle(db, paymentId, committed);
  const items = () => db.select().from(tickets).where(eq(tickets.performanceId, performanceId));
  const notifications = () =>
    db
      .select()
      .from(outbox)
      .where(sql`${outbox.payload}->>'orderId' = ${orderId}`);
  return { db, orderId, userId, performanceId, success, confirm, items, notifications };
}

dbTest("重複・逆順の通知と確定の再配送でも、購入枚数と後続の通知を一度だけ記録する", async ({ db: client }) => {
  const { db, success, confirm, items, notifications, userId } = await fixture(client);
  const first = await recordEvent(db, "mock", success);
  expect(await recordEvent(db, "mock", success)).toBe(first);
  await observePayment(db, "mock", success);
  await observePayment(db, "mock", { ...success, status: "processing" });
  expect(await db.select({ status: payments.status }).from(payments).where(eq(payments.id, success.paymentId))).toEqual(
    [{ status: "succeeded" }],
  );
  const completed = await confirm();
  expect(completed).toMatchObject({ status: "confirmed", newlyConfirmed: true });
  expect(await confirm()).toEqual({ ...completed, newlyConfirmed: false });
  expect(await items()).toHaveLength(1);
  expect(
    await db
      .select({ qty: accountPurchases.quantity })
      .from(accountPurchases)
      .where(eq(accountPurchases.userId, userId)),
  ).toEqual([{ qty: 1 }]);
  const sends: string[] = [];
  const send = (_recipient: string, key: string) => {
    sends.push(key);
  };
  for (const row of completed.pending) {
    const target = await notification(db, row.id);
    if (!target || (target.topic !== "tickets-issued" && target.topic !== "confirmation-email"))
      throw new Error("配信待ちの行が必要です");
    if (target.topic === "confirmation-email") {
      await expect(
        finishNotification(db, target, async () => {
          throw new Error("配信失敗");
        }),
      ).rejects.toThrow("配信失敗");
      expect(await notification(db, row.id)).not.toBeNull();
    }
    await finishNotification(db, target, send);
    await finishNotification(db, target, send);
  }
  const rows = await notifications();
  expect(rows).toHaveLength(2);
  expect(sends).toEqual(rows.filter((row) => row.topic === "confirmation-email").map((row) => row.id));
  expect((await confirm()).pending).toHaveLength(0);
});

dbTest("期限切れ・取り消しの後の成功は再配送されても発券せず、決済ごとの返金を1件残す", async ({ db: client }) => {
  for (const status of ["expired", "canceled"] as const) {
    const { db, success, orderId, confirm, items, notifications } = await fixture(client);
    await db.update(orders).set({ status }).where(eq(orders.id, orderId));
    await db.update(payments).set({ status: "canceled" }).where(eq(payments.id, success.paymentId));
    await observePayment(db, "mock", success);
    // 古い実行が先に DO の成功を受け取っていても、最後の DB の遷移元を必ず確認する。
    expect((await confirm(true)).status).toBe("refund_pending");
    expect((await confirm(false)).status).toBe("refund_pending");
    expect(await items()).toHaveLength(0);
    expect((await notifications()).map((row) => row.topic)).toEqual(["refund"]);
    expect(await db.select().from(refunds).where(eq(refunds.paymentId, success.paymentId))).toHaveLength(1);
  }
});

dbTest("在庫の commit 後に DB が枚数超過を検出したら発券・加算を戻して返金に回す", async ({ db: client }) => {
  const { db, success, performanceId, userId, confirm, items, notifications } = await fixture(client);
  await observePayment(db, "mock", success);
  await db.insert(accountPurchases).values({ userId, performanceId, quantity: 2 });
  expect((await confirm()).status).toBe("refund_pending");
  expect(await items()).toHaveLength(0);
  expect(
    await db
      .select({ quantity: accountPurchases.quantity })
      .from(accountPurchases)
      .where(eq(accountPurchases.userId, userId)),
  ).toEqual([{ quantity: 2 }]);
  expect((await notifications()).map((row) => row.topic)).toEqual(["refund"]);
});

dbTest("署名が正しくても試行の金額・サービス・決済先の ID が異なれば確定に使えない", async ({ db: client }) => {
  const { db, success } = await fixture(client);
  await observePayment(db, "mock", { ...success, status: "processing" });
  await expect(observePayment(db, "mock", { ...success, amountYen: 0 })).rejects.toThrow("一致しません");
  await expect(observePayment(db, "stripe", success)).rejects.toThrow("一致しません");
  await expect(observePayment(db, "mock", { ...success, providerPaymentId: "different" })).rejects.toThrow(
    "一致しません",
  );
});

dbTest("別の試行も遅れて成功したときは確認済みのチケットを保ち、追加の入金だけを返金する", async ({ db: client }) => {
  const { db, success, orderId, confirm, items } = await fixture(client);
  await observePayment(db, "mock", success);
  expect((await confirm()).status).toBe("confirmed");
  const id = crypto.randomUUID();
  await db
    .insert(payments)
    .values({ id, orderId, provider: "mock", idempotencyKey: id, amountYen: 1000, status: "succeeded" });
  for (let i = 0; i < 2; i++) expect((await settle(db, id, true)).status).toBe("confirmed");
  const { pending } = await settle(db, id, true);
  for (const message of pending) {
    const row = await notification(db, message.id);
    if (row?.topic === "refund") {
      const complete = () => finishRefund(db, row, "refund-" + row.refundId);
      expect(await complete()).toEqual({ newlyCompleted: true });
      expect(await complete()).toEqual({ newlyCompleted: false });
      expect(await notification(db, message.id)).toBeNull();
    }
  }
  expect((await db.select().from(orders).where(eq(orders.id, orderId)))[0]?.status).toBe("confirmed");
  expect((await db.select().from(refunds).where(eq(refunds.paymentId, id)))[0]?.completedAt).toBeInstanceOf(Date);
  expect(await items()).toMatchObject([{ status: "valid" }]);
  expect(await db.select().from(refunds).where(eq(refunds.paymentId, id))).toHaveLength(1);
  expect(await db.select().from(refunds).where(eq(refunds.paymentId, success.paymentId))).toHaveLength(0);
});

dbTest("発券に使った決済のみを運営から返金し、二重配送でも指定席の解放を1回記録する", async ({ db: client }) => {
  const { db, success, confirm, orderId, performanceId, userId, items, notifications } = await fixture(client);
  await observePayment(db, "mock", success);
  await confirm();
  const staff = crypto.randomUUID();
  const request = () => db.transaction((tx) => refundOrder(tx, orderId, staff, "purchase_canceled"));
  const result = await request();
  if (typeof result === "string") throw new Error("返金を受け付けられません");
  expect(await request()).toBe("order_conflict");
  expect(await items()).toMatchObject([{ status: "valid" }]);
  const row = await notification(db, result.deliveryId);
  if (row?.topic !== "refund") throw new Error("全額返金の依頼が必要です");
  expect(row.paymentId).toBe(success.paymentId);
  const first = await finishRefund(db, row, "receipt");
  expect(first.newlyCompleted).toBe(true);
  expect(first.deliveryId).toBeTypeOf("string");
  expect(await finishRefund(db, row, "receipt")).toEqual({ newlyCompleted: false });
  expect(await items()).toMatchObject([{ status: "void" }]);
  expect((await notifications()).filter((r) => r.topic === "void-inventory").map((r) => r.id)).toEqual([
    first.deliveryId,
  ]);
  expect(await purchaseCount(db, performanceId, userId, 1)).toMatchObject({ quantity: 0, confirmedIds: [] });
});
