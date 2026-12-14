import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import { expect } from "vitest";
import { beginCancel } from "../../src/db/orders.ts";
import { observePayment } from "../../src/db/payment-events.ts";
import { closeUnpaid, PAGE_SIZE, reviewOrder, reviewPage } from "../../src/db/reconciliation.ts";
import { orders } from "../../src/db/schema/sales.ts";
import { outbox, payments } from "../../src/db/schema/settlement.ts";
import { now } from "../../src/lib/time.ts";
import { dbTest } from "./fixture.ts";
import { sale } from "./sale.ts";

dbTest("会員の取りやめの意図を照合へ引き継ぎ、他の試行が未決着なら期限を過ぎても閉じない", async ({ db: client }) => {
  const { orderId, userId } = await sale(client);
  const db = drizzle(client);
  const attempts = [crypto.randomUUID(), crypto.randomUUID()];
  await db.insert(payments).values(
    attempts.map((id) => ({
      id,
      orderId,
      provider: "mock" as const,
      status: "unknown" as const,
      amountYen: 1000,
      idempotencyKey: id,
    })),
  );
  await beginCancel(db, orderId, userId);
  expect((await reviewOrder(db, orderId))?.order.cancelRequested).toBe(true);
  for (const paymentId of attempts) {
    expect(await closeUnpaid(db, orderId)).toBeUndefined();
    await observePayment(db, "mock", {
      paymentId,
      amountYen: 1000,
      status: "canceled",
      providerPaymentId: "mock-" + paymentId,
    });
  }
  expect((await closeUnpaid(db, orderId))?.status).toBe("canceled");
  expect(await closeUnpaid(db, orderId)).toBeUndefined();
  expect((await db.select().from(orders).where(eq(orders.id, orderId)))[0]?.status).toBe("canceled");
});

dbTest("未送信の先頭ページがすべて残っていても、続きから最後の未送信行を拾える", async ({ db: client }) => {
  const db = drizzle(client);
  await db.insert(outbox).values(
    Array.from({ length: PAGE_SIZE + 1 }, () => ({
      topic: "confirmation-email",
      payload: { orderId: crypto.randomUUID() },
    })),
  );
  await db.insert(outbox).values({ topic: "confirmation-email", payload: {}, sentAt: now() });
  const first = await reviewPage(db, "outbox");
  expect(first).toHaveLength(PAGE_SIZE);
  const last = first.at(-1);
  if (!last) throw new Error("未送信の先頭ページが必要です");
  const second = await reviewPage(db, "outbox", last.id);
  expect(second).toHaveLength(1);
  expect(first).not.toContainEqual(second[0]);
});
