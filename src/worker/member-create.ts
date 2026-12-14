import { createHash } from "node:crypto";
import type { Context } from "hono";
import { z } from "zod";
import type { Transaction } from "../db/connection.ts";
import { runOnce } from "../db/idempotency.ts";
import type { Member } from "../db/member-auth.ts";
import type { Permission } from "../domain/permissions.ts";
import { ApiError, database, jsonInput, type ApiEnv } from "./api.ts";
import { requireMember } from "./member.ts";

/** JSON オブジェクトのキー順や空白で別の要求にならないようにする。配列の順は保つ。 */
function fingerprint(url: URL, input: unknown) {
  const canonical = JSON.stringify(["POST", url.pathname + url.search, input], (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/** 認証済みの作成 POST はこの組をルートに渡す。DB の更新には渡された tx を使う。 */
export function memberCreate<T>(
  permission: Permission,
  schema: z.ZodType<T>,
  create: (tx: Transaction, member: Member, input: T, key: string) => Promise<Response>,
) {
  return [
    requireMember(permission),
    jsonInput(schema),
    async (c: Context<ApiEnv, string, { out: { json: T } }>) => {
      const parsed = z.uuid().safeParse(c.req.header("Idempotency-Key"));
      if (!parsed.success) throw new ApiError("invalid_input");
      const key = parsed.data.toLowerCase();
      const input = c.req.valid("json");
      const member = c.get("member");
      const hash = fingerprint(new URL(c.req.url), input);
      const result = await database(c, (db) =>
        runOnce(db, member.id, key, hash, async (tx) => {
          const response = await create(tx, member, input, key);
          if (response.headers.has("set-cookie")) throw new Error("Cookie を含む応答は保存できません");
          const headers = Object.fromEntries(response.headers);
          return { status: response.status, headers, text: response.body === null ? null : await response.text() };
        }),
      );
      if (!result) throw new ApiError("key_conflict");
      return new Response(result.text, { status: result.status, headers: result.headers });
    },
  ] as const;
}
