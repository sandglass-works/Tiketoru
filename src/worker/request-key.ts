import { createHash } from "node:crypto";
import { z } from "zod";
import { ApiError } from "./api.ts";
import type { StoredResponse } from "../db/idempotency.ts";

/** JSON オブジェクトのキー順や空白で別の要求にならないようにする。配列の順は保つ。 */
export function fingerprint(url: URL, input: unknown) {
  const canonical = JSON.stringify(["POST", url.pathname + url.search, input], (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export async function storable(response: Response): Promise<StoredResponse> {
  if (response.headers.has("set-cookie")) throw new Error("Cookie を含む応答は保存できません");
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    text: response.body === null ? null : await response.text(),
  };
}

export function restore(result: StoredResponse) {
  return new Response(result.text, { status: result.status, headers: result.headers });
}

export function requestKey(value: string | undefined) {
  const parsed = z.uuid().safeParse(value);
  if (!parsed.success) throw new ApiError("invalid_input");
  return parsed.data.toLowerCase();
}
