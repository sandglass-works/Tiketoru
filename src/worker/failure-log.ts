import type { Context } from "hono";
import { routePath } from "hono/route";

export function isOverloaded(error: unknown) {
  return typeof error === "object" && error !== null && "overloaded" in error && error.overloaded === true;
}

type FailureSource = { http: Context; status: number } | { queue: "payments" | "outbox" | "unknown" };

/** 実 URL、ヘッダー、本文、例外文を受け渡さず、登録ルートと数値だけを記録する。 */
export function logFailure(source: FailureSource, error: unknown) {
  const operation =
    "http" in source
      ? { route: routePath(source.http, -1) || "unknown", status: source.status }
      : { queue: source.queue };
  console.error({ event: "operation_failed", reason: isOverloaded(error) ? "overloaded" : "failure", ...operation });
}
