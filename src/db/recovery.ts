import { and, eq, isNull, sql } from "drizzle-orm";
import type { Database } from "./connection.ts";
import { performances, ticketTypes } from "./schema/catalog.ts";
import { outbox } from "./schema/settlement.ts";
import { inspectSales } from "./load-integrity.ts";

export async function recoveryData(db: Database, performanceId: string) {
  const [date] = await db
    .select({ status: performances.status, revision: performances.saleRevision })
    .from(performances)
    .where(eq(performances.id, performanceId));
  if (!date || date.status === "draft") return null;
  const pendingChanges = await db.$count(
    outbox,
    and(
      isNull(outbox.sentAt),
      sql`${outbox.topic} in ('sale-status','void-inventory')`,
      sql`${outbox.payload}->>'performanceId' = ${performanceId}`,
    ),
  );
  const general = await db
    .select({ id: ticketTypes.id, quota: ticketTypes.quota, sold: ticketTypes.sold })
    .from(ticketTypes)
    .where(and(eq(ticketTypes.performanceId, performanceId), eq(ticketTypes.kind, "general")));
  const sale = await inspectSales(db, performanceId);
  return { status: date.status, revision: date.revision, pendingChanges, general, sale };
}
