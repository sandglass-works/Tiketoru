import type { Transaction } from "./connection.ts";
import { auditLogs } from "./schema/settlement.ts";

export function audit(tx: Transaction, record: typeof auditLogs.$inferInsert) {
  return tx.insert(auditLogs).values(record);
}
