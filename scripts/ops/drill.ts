import { eq, sql } from "drizzle-orm";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { withDatabase } from "../../src/db/connection.ts";
import { orders, orderItems, tickets } from "../../src/db/schema/sales.ts";
import { letter } from "../../src/domain/settlement.ts";
import { now } from "../../src/lib/time.ts";
import { trialMember, trialSale } from "../load/fixture.ts";
import type { Client } from "./client.ts";

export async function orderState(connection: string, orderId: string) {
  return withDatabase(connection, async (db) => {
    const [order] = await db
      .select({
        orderId: orders.id,
        performance: orders.performanceId,
        status: orders.status,
        tickets: sql<number>`count(${tickets.id}) filter (where ${tickets.status} <> 'void')::int`,
      })
      .from(orders)
      .leftJoin(orderItems, eq(orderItems.orderId, orders.id))
      .leftJoin(tickets, eq(tickets.orderItemId, orderItems.id))
      .where(eq(orders.id, orderId))
      .groupBy(orders.id);
    if (!order) throw new Error("指定した注文がありません");
    return order;
  });
}

export async function drill(client: Client, connection: string) {
  // 運営スタッフの資格情報が違う場合は、演習データの作成前に止める。
  letter.array().parse(await (await client.staff("/ops/dlq")).json());
  const { session, sale } = await withDatabase(connection, async (db) => ({
    session: await trialMember(db),
    sale: await trialSale(db, 1),
  }));
  const cookies = new Map([["__Host-session", session.token]]);
  async function buyer(path: string, body?: unknown) {
    const Cookie = Array.from(cookies, ([name, value]) => name + "=" + value).join("; ");
    const response = await client.call(path, { Cookie }, body);
    for (const cookie of response.headers.getSetCookie()) {
      const pair = /^([^=]+)=([^;]*)/.exec(cookie);
      if (pair?.[1] && pair[2]) cookies.set(pair[1], pair[2]);
    }
    if (response.status === 503) return { state: "waiting", pollAfterMs: 5000 };
    if (path.endsWith("/queue") && body !== undefined) return;
    return response.json();
  }

  const base = "/performances/" + sale.performanceId;
  await buyer(base + "/queue", { turnstileToken: "trial" });
  const until = now().getTime() + 60000;
  for (;;) {
    const view = z
      .object({ state: z.string(), pollAfterMs: z.number().positive().optional() })
      .parse(await buyer(base + "/queue"));
    if (view.state === "admitted") break;
    if (now().getTime() >= until) throw new Error("演習の入場待ちが時間切れです");
    await sleep(view.pollAfterMs ?? 1000);
  }
  await buyer(base + "/shopping", {});
  const { holdId } = z.object({ holdId: z.string() }).parse(await buyer(base + "/holds", { seats: sale.seatIds }));
  await client.staff("/ops/arm", { holdId });
  const { orderId } = z.object({ orderId: z.uuid() }).parse(await buyer("/orders", { holdId }));
  console.log("演習の注文", { performance: sale.performanceId, orderId });
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    const result = await client.staff("/ops/drill/" + holdId);
    const item = letter.nullable().parse(await result.json());
    if (!item) continue;
    const order = await orderState(connection, orderId);
    if (order.status !== "pending_payment" || order.tickets !== 0) throw new Error("再投入前に注文が決着しています");
    console.log("DLQ 到着", item, order);
    return;
  }
  throw new Error("演習の決済通知が DLQ に届いたことを確認できません");
}
