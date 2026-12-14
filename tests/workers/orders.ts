import { env, exports } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { expect, inject } from "vitest";
import { z } from "zod";
import type { Database } from "../../src/db/connection.ts";
import { shardIndex, shardName } from "../../src/domain/queue.ts";
import entry from "../../src/worker/entry.ts";
import type { ApiBindings } from "../../src/worker/api.ts";
import { generalSale } from "../db/sale.ts";
import { member, enter, siteverify } from "./shopping.ts";

export async function orderFixture(db: Database, sender = (request: Request) => sendRequest(request, env)) {
  const { performanceId, ticketTypeId } = await generalSale(db, inject("shoppingFixture").performanceId, 1500);
  const buyer = await member(db, sender),
    base = "/performances/" + performanceId;
  siteverify();
  await enter(buyer, performanceId);
  expect((await buyer(base + "/shopping", "POST", {})).status).toBe(201);
  const held = await buyer(base + "/holds", "POST", { ticketTypeId, quantity: 2 });
  const { holdId } = z.object({ holdId: z.string() }).parse(await held.json());
  const shard = exports.QueueShard.getByName(shardName(performanceId, await shardIndex(buyer.id)));
  expect((await shard.report()).occupied).toBe(1);
  return { buyer, holdId, performanceId, ticketTypeId, shard };
}

export async function placeOrder(buyer: Awaited<ReturnType<typeof member>>, holdId: string) {
  const response = await buyer("/orders", "POST", { holdId });
  expect(response.status).toBe(201);
  return z.object({ orderId: z.uuid(), paymentId: z.uuid() }).parse(await response.json());
}

export async function sendRequest(request: Request, bindings: ApiBindings) {
  const ctx = createExecutionContext();
  const response = await entry.fetch(request, bindings, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
