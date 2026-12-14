import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { notificationTopics } from "../domain/settlement.ts";
import { now } from "../lib/time.ts";
import type { Database } from "./connection.ts";
import { users } from "./schema/members.ts";
import { refundDelivery } from "./refunds.ts";
import { orders } from "./schema/sales.ts";
import { auditLogs, outbox } from "./schema/settlement.ts";

export async function notification(db: Database, id: string) {
  const [row] = await db.select().from(outbox).where(eq(outbox.id, id));
  if (!row) throw new Error("配信する outbox 行がありません");
  if (row.sentAt !== null) return null;
  if (row.topic === "refund") return refundDelivery(db, row.id, row.payload);
  const topic = z.enum(notificationTopics).parse(row.topic);
  const { orderId } = z.object({ orderId: z.uuid() }).parse(row.payload);
  const [recipient] = await db
    .select({ email: users.email, userId: orders.userId, performanceId: orders.performanceId, holdId: orders.holdId })
    .from(orders)
    .innerJoin(users, eq(users.id, orders.userId))
    .where(eq(orders.id, orderId));
  if (!recipient) throw new Error("発券通知の宛先がありません");
  return { id, orderId, topic, createdAt: row.createdAt, ...recipient };
}

export async function finishNotification(
  db: Database,
  row: Exclude<Awaited<ReturnType<typeof notification>>, null | { topic: "refund" }>,
  send: (recipient: string, key: string) => void,
) {
  await db.transaction(async (tx) => {
    const [first] = await tx
      .update(outbox)
      .set({ sentAt: now() })
      .where(and(eq(outbox.id, row.id), isNull(outbox.sentAt)))
      .returning({ id: outbox.id });
    if (!first) return;
    if (row.topic === "tickets-issued") {
      await tx
        .insert(auditLogs)
        .values({ id: row.id, actorId: "outbox", action: "tickets_issued", targetId: row.orderId });
    } else {
      // 現在の送信口は同期的なローカルのログ。送信に失敗したら sent_at も戻す。
      send(row.email, row.id);
    }
  });
}
