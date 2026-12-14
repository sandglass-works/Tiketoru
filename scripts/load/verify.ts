import { eq, and, max, ne } from "drizzle-orm";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { Database } from "../../src/db/connection.ts";
import { inspectSales, salesConsistent } from "../../src/db/load-integrity.ts";
import { tickets, orderItems, orders } from "../../src/db/schema/sales.ts";
import { now } from "../../src/lib/time.ts";
import type { readMetrics } from "./metrics.ts";

const inventory = z.object({
  onlyInventory: z.int(),
  onlyTickets: z.int(),
  differentOwner: z.int(),
  available: z.int(),
  deadLetter: z.boolean(),
  retriedOutbox: z.boolean(),
});
type Metrics = Awaited<ReturnType<typeof readMetrics>>;

export async function verifyRun(
  db: Database,
  scenario: string,
  origin: string,
  performance: string,
  seatCount: number,
  members: string[],
  metrics: Metrics,
  signal: AbortSignal,
) {
  const { counts, receipts } = metrics;
  const stoppingPayments = scenario === "s8-payment",
    stoppingMail = scenario === "s8-mail";
  const review = scenario === "s6-loss" || stoppingPayments;
  let until = now().getTime() + 90_000;
  if (review) {
    // checkout で延長された実際の注文期限に、照合と Queue の配送を待つ5分を足す。
    const [last] = await db
      .select({ expiresAt: max(orders.expiresAt) })
      .from(orders)
      .where(eq(orders.performanceId, performance));
    if (last?.expiresAt) until = Math.max(until, last.expiresAt.getTime() + 5 * 60_000);
  }
  let nextReview = 0;
  for (;;) {
    signal.throwIfAborted();
    const sale = await inspectSales(db, performance);
    const time = now().getTime();
    const url = new URL("/api/load/inventory?performance=" + performance, origin);
    const res = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: "error" });
    if (!res.ok) throw new Error("在庫の検査が HTTP " + res.status);
    const stock = inventory.parse(await res.json());
    const finished =
      sale.openOrders === 0 &&
      sale.confirmedOrders === counts.ordered &&
      sale.issuedTickets === counts.ordered &&
      sale.closedUnpaid === counts.unavailable &&
      (stoppingPayments ? stock.available === seatCount : true) &&
      (stoppingMail
        ? sale.pendingMail === counts.ordered && stock.retriedOutbox && sale.pendingDeliveries === sale.pendingMail
        : sale.pendingDeliveries === 0);
    if (finished || time >= until) {
      const issued = await db
        .select({ order: orderItems.orderId, owner: tickets.userId, seat: tickets.seatId })
        .from(tickets)
        .innerJoin(orderItems, eq(orderItems.id, tickets.orderItemId))
        .where(and(eq(tickets.performanceId, performance), ne(tickets.status, "void")));
      const unmatched = issued.filter((ticket) => {
        const receipt = receipts.get(ticket.order);
        return !receipt || ticket.owner !== members[receipt.buyer] || (ticket.seat ?? "general") !== receipt.seat;
      }).length;
      const missingOrders = receipts.size - new Set(issued.map((t) => t.order).filter((id) => receipts.has(id))).size;
      const completed = Object.values(counts).reduce((a, b) => a + b, 0);
      const exercised = completed === members.length && (scenario !== "s3" || (counts.ordered > 0 && counts.lost > 0));
      const ok =
        finished &&
        exercised &&
        (scenario !== "s6-loss" || (counts.ordered === members.length && sale.paymentNotifications === 0)) &&
        (!stoppingPayments ||
          (counts.unavailable === members.length && sale.expiredAfterCancel === counts.unavailable)) &&
        salesConsistent(sale) &&
        !stock.deadLetter &&
        stock.onlyInventory === 0 &&
        stock.onlyTickets === 0 &&
        stock.differentOwner === 0 &&
        unmatched === 0 &&
        missingOrders === 0;
      return { ok, finished, completed, expected: members.length, unmatched, missingOrders, sale, stock };
    }
    if (review && time >= nextReview) {
      const response = await fetch(origin + "/api/load/reconcile", {
        method: "POST",
        headers: { Origin: origin },
        signal: AbortSignal.timeout(5000),
        redirect: "error",
      });
      if (response.status !== 204) throw new Error("注文照合を起動できませんでした: " + response.status);
      nextReview = time + 60_000;
    }
    await sleep(review ? 4000 : 1000, undefined, { signal });
  }
}
