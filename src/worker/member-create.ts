import { requestKey, fingerprint, restore, storable } from "./request-key.ts";
import type { Context } from "hono";
import { z } from "zod";
import type { Transaction } from "../db/connection.ts";
import { claimRequest, finishRequest, runOnce } from "../db/idempotency.ts";
import type { Member } from "../db/member-auth.ts";
import type { Permission } from "../domain/permissions.ts";
import { ApiError, database, jsonInput, type ApiEnv } from "./api.ts";
import { requireMember } from "./member.ts";

function identity(c: Context<ApiEnv>, input: unknown) {
  const key = requestKey(c.req.header("Idempotency-Key"));
  return { member: c.get("member"), key, hash: fingerprint(new URL(c.req.url), input) };
}

type CreateContext<T> = Context<ApiEnv, string, { in: { json: T }; out: { json: T } }>;

function createHandlers<T>(
  permission: Permission,
  schema: z.ZodType<T>,
  handle: (c: CreateContext<T>, input: T, request: ReturnType<typeof identity>) => Promise<Response>,
) {
  return [
    requireMember(permission),
    jsonInput(schema),
    (c: CreateContext<T>) => {
      const input = c.req.valid("json");
      return handle(c, input, identity(c, input));
    },
  ] as const;
}

/** 認証済みの作成 POST はこの組をルートに渡す。DB の更新には渡された tx を使う。 */
export function memberCreate<T>(
  permission: Permission,
  schema: z.ZodType<T>,
  create: (tx: Transaction, member: Member, input: T, key: string) => Promise<Response>,
) {
  return createHandlers(permission, schema, async (c, input, { member, key, hash }) => {
    const result = await database(c, (db) =>
      runOnce(db, member.id, key, hash, async (tx) => storable(await create(tx, member, input, key))),
    );
    if (!result) throw new ApiError("key_conflict");
    return restore(result);
  });
}

/** 外部 RPC を待つ間は DB 接続を返す。呼び先でも同じキーの最初の結果を保存する。 */
export function memberRpc<T>(
  permission: Permission,
  schema: z.ZodType<T>,
  perform: (c: Context<ApiEnv>, input: T, key: string, retrying: boolean) => Promise<Response>,
  respond: (c: Context<ApiEnv>, response: Response) => Promise<Response> | Response = (_c, response) => response,
) {
  return createHandlers(permission, schema, async (c, input, { member, key, hash }) => {
    const claimed = await database(c, (db) => claimRequest(db, member.id, key, hash));
    if (claimed === "conflict") throw new ApiError("key_conflict");
    if (typeof claimed !== "string") return respond(c, restore(claimed));
    const response = await perform(c, input, key, claimed === "pending");
    const saved = await storable(response);
    return respond(c, restore(await database(c, (db) => finishRequest(db, member.id, key, saved))));
  });
}
