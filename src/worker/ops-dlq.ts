import { z } from "zod";
import { letter, outboxMessage, paymentMessage } from "../domain/settlement.ts";
import { ApiError, type ApiBindings } from "./api.ts";

type Letter = z.infer<typeof letter>;
interface Store {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; cursor?: string | undefined }): Promise<{
    keys: { name: string }[];
    list_complete: boolean;
    cursor?: string;
  }>;
}
export interface OpsBindings extends ApiBindings {
  OPS_DLQ: Store;
  OPS_TARGET: { port: number; mode: string; queues: { payments: string; outbox: string } };
}

const saved = z.strictObject({ source: z.string(), body: z.unknown() });
const key = (ref: Letter) => "dlq/" + ref.queue + "/" + ref.id;

export async function capture(env: OpsBindings, batch: MessageBatch<unknown>) {
  const names = env.OPS_TARGET.queues;
  const queue = (["payments", "outbox"] as const).find((kind) => names[kind] + "-dlq" === batch.queue);
  if (!queue) throw new Error("演習用の DLQ と一致しません");
  for (const message of batch.messages) {
    const ref = letter.parse({ queue, id: message.id });
    await env.OPS_DLQ.put(key(ref), JSON.stringify({ source: names[queue], body: message.body }));
    message.ack();
  }
}

export async function listLetters(env: OpsBindings) {
  const items: Letter[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.OPS_DLQ.list({ prefix: "dlq/", cursor });
    for (const { name } of page.keys) {
      const [, queue, id] = name.split("/");
      items.push(letter.parse({ queue, id }));
    }
    if (page.list_complete) break;
    if (!page.cursor || page.cursor === cursor) throw new Error("DLQ の一覧が途中です");
    cursor = page.cursor;
  } while (cursor);
  return items;
}

export async function replay(env: OpsBindings, ref: Letter) {
  const raw = await env.OPS_DLQ.get(key(ref));
  if (raw === null) throw new ApiError("not_found");
  const { source, body } = saved.parse(JSON.parse(raw));
  if (source !== env.SETTLEMENT_QUEUES?.[ref.queue] || source !== env.OPS_TARGET.queues[ref.queue])
    throw new ApiError("invalid_input");
  if (ref.queue === "payments") {
    if (!env.PAYMENT_EVENTS) throw new ApiError("unavailable");
    await env.PAYMENT_EVENTS.send(paymentMessage.parse(body));
  } else {
    if (!env.OUTBOX_QUEUE) throw new ApiError("unavailable");
    await env.OUTBOX_QUEUE.send(outboxMessage.parse(body));
  }
  await env.OPS_DLQ.delete(key(ref));
}
