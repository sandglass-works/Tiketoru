import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { qrKeyPair } from "../../tests/lib/ticket-keys.ts";
import { publicKeys, verifyTicket } from "../domain/ticket-qr.ts";
import app from "./index.ts";
import { issueQr } from "./ticket-keys.ts";

it("workerd の Ed25519 で発行した QR を公開鍵 API の応答だけで照合できる", async () => {
  const key = await qrKeyPair();
  const raw = JSON.stringify([key.private]);
  const res = await app.request("/api/gate/keys", {}, { ...env, TICKET_KEYS: raw });
  expect(res.status).toBe(200);
  const keys = publicKeys.parse(await res.json());
  expect(keys.keys).toEqual([key.public]);
  const claims = { ticketId: crypto.randomUUID(), performanceId: crypto.randomUUID() };
  expect(await verifyTicket(keys, await issueQr(raw, claims), claims.performanceId)).toBe(claims.ticketId);
  expect((await app.request("/api/gate/keys", {}, { ...env, TICKET_KEYS: "" })).status).toBe(503);
});
