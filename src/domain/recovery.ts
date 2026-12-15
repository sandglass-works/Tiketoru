import { z } from "zod";
import { PUBLIC_PERFORMANCE_STATUSES } from "./statuses.ts";

const count = z.int().nonnegative();
export const recoveryReport = z.strictObject({
  status: z.enum(PUBLIC_PERFORMANCE_STATUSES),
  revision: count,
  appliedRevision: count,
  appliedStatus: z.enum(PUBLIC_PERFORMANCE_STATUSES).nullable(),
  pauseApplied: z.boolean(),
  occupied: count,
  openOrders: count,
  unsettledPayments: count,
  pendingChanges: count,
  held: count,
  generalMismatch: count,
  onlyInventory: count,
  onlyTickets: count,
  differentOwner: count,
  confirmedOrders: count,
  issuedTickets: count,
});
export type Report = z.infer<typeof recoveryReport>;

export function canRestore(
  report: Pick<
    Report,
    | "status"
    | "revision"
    | "appliedStatus"
    | "appliedRevision"
    | "pauseApplied"
    | "occupied"
    | "openOrders"
    | "unsettledPayments"
    | "pendingChanges"
    | "held"
  >,
) {
  return (
    (report.status === "paused" || report.status === "closed") &&
    report.status === report.appliedStatus &&
    report.revision === report.appliedRevision &&
    report.pauseApplied &&
    report.occupied === 0 &&
    report.openOrders === 0 &&
    report.unsettledPayments === 0 &&
    report.pendingChanges === 0 &&
    report.held === 0
  );
}

export function canResume(report: Report) {
  return (
    canRestore(report) &&
    report.status === "paused" &&
    report.generalMismatch === 0 &&
    report.onlyInventory === 0 &&
    report.onlyTickets === 0 &&
    report.differentOwner === 0
  );
}
