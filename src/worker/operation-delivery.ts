import { withDatabase, type Database } from "../db/connection.ts";
import { markDelivered, notification } from "../db/outbox.ts";
import { shopperName } from "../domain/shopping.ts";
import { ApiError, type ApiBindings } from "./api.ts";

type OperationDelivery = Extract<
  NonNullable<Awaited<ReturnType<typeof notification>>>,
  { topic: "sale-status" | "void-inventory" }
>;

export async function deliverOperation(env: ApiBindings, row: OperationDelivery) {
  if (row.topic === "sale-status") {
    if (!env.applySaleStatus) throw new ApiError("unavailable");
    await env.applySaleStatus(row.settings, row.status, row.revision);
  } else {
    if (!env.shoppingRuntime) throw new ApiError("unavailable");
    await env.shoppingRuntime.shopper(shopperName(row.performanceId, row.userId)).voidInventory(row.holdId);
  }
  return databaseForDelivery(env, (db) => markDelivered(db, row.id));
}

export function databaseForDelivery<T>(env: ApiBindings, run: (db: Database) => Promise<T>) {
  if (!env.HYPERDRIVE) throw new ApiError("unavailable");
  return withDatabase(env.HYPERDRIVE.connectionString, run);
}
