import { Buffer } from "node:buffer";
import { now } from "../lib/time.ts";
import { notificationSchema } from "./provider.ts";

const encoder = new TextEncoder();
const SIGNATURE_WINDOW_SECONDS = 300;

function hmacKey(secret: string) {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

export async function signMockNotification(secret: string, body: string) {
  const timestamp = Math.floor(now().getTime() / 1000);
  const mac = await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(`${timestamp}.${body}`));
  return `${timestamp}.${Buffer.from(mac).toString("hex")}`;
}

export async function verifyMockNotification(secret: string, body: string, signature: string | null) {
  const parts = /^(\d{1,12})\.([a-f0-9]{64})$/.exec(signature ?? "");
  if (!parts?.[1] || !parts[2]) return null;
  if (Math.abs(Math.floor(now().getTime() / 1000) - Number(parts[1])) > SIGNATURE_WINDOW_SECONDS) return null;
  const valid = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret),
    Buffer.from(parts[2], "hex"),
    encoder.encode(`${parts[1]}.${body}`),
  );
  if (!valid) return null;
  try {
    const raw: unknown = JSON.parse(body);
    const result = notificationSchema.safeParse(raw);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
