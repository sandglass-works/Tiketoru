import { Hono, type MiddlewareHandler } from "hono";
import { timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";
import { z } from "zod";
import { tokenHash } from "../db/member-auth.ts";
import { ownedTickets, recordScan } from "../db/tickets.ts";
import { can } from "../domain/permissions.ts";
import { batchLimit, scanInput, verifyTicket } from "../domain/ticket-qr.ts";
import { ApiError, database, jsonInput, type ApiEnv } from "./api.ts";
import { requireMember } from "./member.ts";
import { id } from "./shopping.ts";
import { issueQr, secretValue, ticketKeys } from "./ticket-keys.ts";

const devices = z
  .array(z.strictObject({ deviceId: z.uuid(), performanceId: z.uuid(), hash: z.string().regex(/^[0-9a-f]{64}$/) }))
  .refine((list) => new Set(list.map((item) => item.deviceId)).size === list.length);

const requireGate: MiddlewareHandler<ApiEnv> = async (c, next) => {
  const credentials = /^Bearer ([0-9a-f-]{36})\.([a-zA-Z0-9_-]{43})$/i.exec(c.req.header("Authorization") ?? "");
  const token = credentials?.[2];
  if (!token) throw new ApiError("device_unauthenticated");
  const device = secretValue(c.env.GATE_DEVICES, devices).find((item) => item.deviceId === credentials?.[1]);
  if (!device || !timingSafeEqual(Buffer.from(tokenHash(token), "hex"), Buffer.from(device.hash, "hex")))
    throw new ApiError("device_unauthenticated");
  if (!can({ role: "gate" }, "recordEntry")) throw new ApiError("forbidden");
  c.set("gate", { deviceId: device.deviceId, performanceId: device.performanceId });
  return next();
};

export const ticketApi = new Hono<ApiEnv>()
  .get("/me/tickets", requireMember("readSelf"), async (c) =>
    c.json({ tickets: await database(c, (db) => ownedTickets(db, c.get("member").id)) }),
  )
  .get("/tickets/:ticketId", requireMember("readSelf"), async (c) => {
    const ticketId = id(c.req.param("ticketId"));
    const [ticket] = await database(c, (db) => ownedTickets(db, c.get("member").id, ticketId));
    if (!ticket) throw new ApiError("not_found");
    const qr =
      ticket.status === "valid"
        ? await issueQr(c.env.TICKET_KEYS, { ticketId, performanceId: ticket.performanceId })
        : null;
    return c.json({ ...ticket, qr });
  })
  .get("/gate/keys", (c) => c.json(ticketKeys(c.env.TICKET_KEYS).jwks, 200, { "Cache-Control": "no-cache" }))
  .post(
    "/gate/scans",
    requireGate,
    jsonInput(z.strictObject({ scans: z.array(scanInput).min(1).max(batchLimit) })),
    async (c) => {
      const { jwks } = ticketKeys(c.env.TICKET_KEYS);
      const device = c.get("gate");
      const scans = c.req.valid("json").scans;
      const results = await database(c, async (db) => {
        const collected = [];
        for (const scan of scans) {
          const ticketId = await verifyTicket(jwks, scan.qr, device.performanceId);
          collected.push(await recordScan(db, device, scan, ticketId));
        }
        return collected;
      });
      return c.json({ results }, 200, { "Cache-Control": "private, no-store" });
    },
  );
