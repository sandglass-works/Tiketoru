import { expect, it } from "vitest";
import { base64url, importJWK, SignJWT } from "jose";
import { qrKeyPair } from "../../tests/lib/ticket-keys.ts";
import { issueQr, ticketKeys } from "../worker/ticket-keys.ts";
import { qrAlgorithm, verifyTicket } from "./ticket-qr.ts";

it("次の公開鍵を先に配り、切り替え前後の QR を同じ公開鍵セットで確認する", async () => {
  const old = await qrKeyPair(),
    next = await qrKeyPair();
  const before = JSON.stringify([old.private, next.public]),
    after = JSON.stringify([next.private, old.public]);
  const claims = { ticketId: crypto.randomUUID(), performanceId: crypto.randomUUID() };
  const keys = ticketKeys(before).jwks;
  expect(keys.keys).toEqual([old.public, next.public]);
  const first = await issueQr(before, claims);
  const second = await issueQr(after, claims);
  for (const qr of [first, second]) expect(await verifyTicket(keys, qr, claims.performanceId)).toBe(claims.ticketId);
  expect(await verifyTicket(ticketKeys(JSON.stringify([next.private])).jwks, first, claims.performanceId)).toBeNull();
  expect(await verifyTicket(keys, second, crypto.randomUUID())).toBeNull();
  const parts = second.split(".");
  parts[1] = base64url.encode(JSON.stringify({ ...claims, ticketId: crypto.randomUUID() }));
  expect(await verifyTicket(keys, parts.join("."), claims.performanceId)).toBeNull();
  const key = await importJWK(next.private, qrAlgorithm);
  for (const header of [
    { alg: qrAlgorithm, kid: next.public.kid, typ: "queue-ticket" },
    { alg: qrAlgorithm, typ: "ticket-entry" },
  ]) {
    const qr = await new SignJWT(claims).setProtectedHeader(header).sign(key);
    expect(await verifyTicket(keys, qr, claims.performanceId)).toBeNull();
  }
  expect(() => ticketKeys(JSON.stringify([old.private, old.public]))).toThrow();
  expect(() => ticketKeys(JSON.stringify([old.private, next.private]))).toThrow();
});
