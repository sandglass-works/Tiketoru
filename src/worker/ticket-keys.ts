import { importJWK, SignJWT } from "jose";
import { z } from "zod";
import {
  publicKeys,
  qrAlgorithm,
  qrPurpose,
  signingKey,
  verificationKey,
  type TicketClaims,
} from "../domain/ticket-qr.ts";
import { ApiError } from "./api.ts";

export function secretValue<T>(raw: string | undefined, schema: z.ZodType<T>): T {
  try {
    return schema.parse(JSON.parse(raw ?? ""));
  } catch {
    throw new ApiError("unavailable");
  }
}

export function ticketKeys(raw: string | undefined) {
  const [active, other] = secretValue(raw, z.tuple([signingKey, verificationKey.optional()]));
  const { kty, crv, kid, x } = active;
  const jwks = publicKeys.safeParse({ keys: [{ kty, crv, kid, x }, ...(other ? [other] : [])] });
  if (!jwks.success) throw new ApiError("unavailable");
  return { active, jwks: jwks.data };
}

export async function issueQr(raw: string | undefined, claims: TicketClaims) {
  const { active } = ticketKeys(raw);
  const key = await importJWK(active, qrAlgorithm);
  return new SignJWT(claims).setProtectedHeader({ alg: qrAlgorithm, typ: qrPurpose, kid: active.kid }).sign(key);
}
