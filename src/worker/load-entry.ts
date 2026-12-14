import { exports } from "cloudflare:workers";
import { z } from "zod";
import { withDatabase } from "../db/connection.ts";
import { inventoryName } from "../domain/inventory.ts";
import { readSeatInventory } from "../db/inventory.ts";
import { compareSeatInventory } from "./compare-inventory.ts";
import type { ApiBindings } from "./api.ts";
import entry from "./entry.ts";
import { now } from "../lib/time.ts";

const handler: ExportedHandler<ApiBindings> = entry;
const outboxRetryKey = "https://example.com/load/outbox-retry";
const deadLetterKey = "https://example.com/load/dead-letter";

export * from "./mock-entry.ts";

/** @public 試験専用のローカル Worker。模擬決済の内部配送は通常の入口へ渡す。 */
export default {
  ...entry,
  async queue(batch: MessageBatch<unknown>, env: ApiBindings, ctx: ExecutionContext) {
    if (batch.queue.endsWith("-dlq")) {
      const cache = await caches.open("load-result");
      await cache.put(deadLetterKey, new Response("1", { headers: { "Cache-Control": "max-age=3600" } }));
      batch.ackAll();
      return;
    }
    if (batch.queue === env.SETTLEMENT_QUEUES?.outbox && batch.messages.some((msg) => msg.attempts > 1)) {
      const cache = await caches.open("load-result");
      await cache.put(outboxRetryKey, new Response("1", { headers: { "Cache-Control": "max-age=3600" } }));
    }
    await entry.queue(batch, env, ctx);
  },
  async fetch(request: Request, env: ApiBindings & { LOAD_SCENARIO?: string }, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (!["127.0.0.1", "localhost"].includes(url.hostname)) return entry.fetch(request, env, ctx);
    if (url.pathname === "/api/load/ready")
      return Response.json({ loadTest: true, reconciliation: Boolean(handler.scheduled) });
    if (
      url.pathname === "/api/load/reconcile" &&
      request.method === "POST" &&
      request.headers.get("Origin") === url.origin
    ) {
      if (!handler.scheduled) return new Response("注文照合が必要です", { status: 503 });
      await handler.scheduled({ scheduledTime: now().getTime(), cron: "* * * * *", noRetry() {} }, env, ctx);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/api/load/inventory" && request.method === "GET") {
      const id = z.uuid().parse(url.searchParams.get("performance"));
      if (!env.HYPERDRIVE) throw new Error("試験用 DB が必要です");
      return withDatabase(env.HYPERDRIVE.connectionString, async (db) => {
        const differences = await compareSeatInventory(db, id);
        let available = 0;
        for (const section of await readSeatInventory(db, id)) {
          const stub = exports.SeatSection.getByName(inventoryName(id, section.sectionId, section.part));
          available += (await stub.available()).length;
        }
        const cache = await caches.open("load-result");
        const deadLetter = Boolean(await cache.match(deadLetterKey)),
          retriedOutbox = Boolean(await cache.match(outboxRetryKey));
        return Response.json({ ...differences, available, deadLetter, retriedOutbox });
      });
    }
    return entry.fetch(
      request,
      {
        ...env,
        ...(env.LOAD_SCENARIO === "s8-payment" && url.pathname === "/api/orders"
          ? { MOCK_PAYMENT_OPTIONS: JSON.stringify({ unavailable: true }) }
          : {}),
        siteverify: async () => Response.json({ success: true, hostname: env.TURNSTILE_HOSTNAME }),
      },
      ctx,
    );
  },
};
