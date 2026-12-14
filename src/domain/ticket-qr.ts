import { importJWK, jwtVerify } from "jose";
import { z } from "zod";
import { SCAN_RESULTS } from "./statuses.ts";

export const qrAlgorithm = "Ed25519";
export const qrPurpose = "ticket-entry";
const keyMaterial = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const verificationKey = z.strictObject({
  kty: z.literal("OKP"),
  crv: z.literal("Ed25519"),
  kid: z.string().min(1).max(80),
  x: keyMaterial,
});
export const signingKey = verificationKey.extend({ d: keyMaterial });
export const publicKeys = z.strictObject({
  keys: z
    .array(verificationKey)
    .min(1)
    .max(2)
    .refine((keys) => new Set(keys.map((key) => key.kid)).size === keys.length),
});
export type PublicKeys = z.infer<typeof publicKeys>;
const ticketClaims = z.strictObject({ ticketId: z.uuid(), performanceId: z.uuid() });
export type TicketClaims = z.infer<typeof ticketClaims>;

/** 入場口と集約 API は、事前に取り込んだ公開鍵と担当日程だけを信頼する。 */
export async function verifyTicket(keys: PublicKeys, qr: string, performanceId: string) {
  try {
    const { payload } = await jwtVerify(
      qr,
      async (header) => {
        const key = keys.keys.find((candidate) => candidate.kid === header.kid);
        if (!key) throw new Error("未知の署名鍵です");
        return importJWK(key, qrAlgorithm);
      },
      { algorithms: [qrAlgorithm], typ: qrPurpose },
    );
    const ticket = ticketClaims.parse(payload);
    return ticket.performanceId === performanceId ? ticket.ticketId : null;
  } catch {
    return null;
  }
}

export const batchLimit = 32;
export const scanInput = z.strictObject({
  scanId: z.uuid().toLowerCase(),
  scannedAt: z.iso.datetime({ precision: 3 }),
  qr: z.string().min(1).max(1024),
});
export type Scan = z.infer<typeof scanInput>;
export const receipt = z.strictObject({ scanId: z.uuid(), result: z.enum([...SCAN_RESULTS, "conflict"]) });
