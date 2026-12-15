import type { InferEnv, SendEmailBinding } from "cf/config";
import { isOverloaded, logFailure } from "./failure-log.ts";
import type { MetricBindings } from "../domain/metrics.ts";
import type { Report } from "../domain/recovery.ts";
import type { PaymentMessage } from "../domain/settlement.ts";
import type { QueueAccess, QueueSettings } from "../domain/queue.ts";
import type { Shopper } from "../domain/shopping.ts";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { validator } from "hono/validator";
import { z } from "zod";
import type { PaymentBindings } from "../payments/settings.ts";
import { PaymentUnavailable, type PaymentService } from "../payments/provider.ts";
import { withDatabase, type Database } from "../db/connection.ts";
import type { Member } from "../db/member-auth.ts";

type CacheAccess = {
  match(key: string): Promise<Response | undefined>;
  put(key: string, response: Response): Promise<void>;
};
type MailBindings = InferEnv<{ env: { EMAIL: SendEmailBinding } }>;
export interface ApiBindings extends PaymentBindings, MetricBindings, Partial<MailBindings> {
  paymentService?: (name?: PaymentService["name"]) => PaymentService;
  SETTLEMENT_QUEUES?: { payments: string; outbox: string };
  PAYMENT_EVENTS?: { send(message: PaymentMessage): Promise<unknown> };
  OUTBOX_QUEUE?: { send(message: { outboxId: string }): Promise<unknown> };
  inspectInventory?: (db: Database, performance: string) => Promise<Report | null>;
  restoreInventory?: (performance: string, revision: number, requestId: string) => Promise<boolean>;
  applySaleStatus?: (settings: QueueSettings, status: "paused" | "on_sale", revision: number) => Promise<void>;
  shoppingRuntime?: {
    shopper(name: string): Shopper;
    cache(): Promise<CacheAccess>;
  };
  queueRuntime?: {
    colo: string;
    shard(name: string): QueueAccess;
    cache(): Promise<CacheAccess>;
  };
  ADMISSION_KEYS?: string;
  TICKET_KEYS?: string;
  GATE_DEVICES?: string;
  STAFF_AUTH_MODE?: string;
  STAFF_ACCESS_ISSUER?: string;
  STAFF_ACCESS_AUDIENCE?: string;
  STAFF_GRANTS?: string;
  STAFF_LOCAL_AUTH?: string;
  QUEUE_TURNSTILE_ACTION?: string;
  HYPERDRIVE?: { connectionString: string };
  MEMBER_LIMIT?: { limit(options: { key: string }): Promise<{ success: boolean }> };
  MAIL_MODE: string;
  MAIL_FROM?: string;
  LOGIN_CODE_SECRET?: string;
  siteverify?: typeof fetch;
  TURNSTILE_SECRET?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_HOSTNAME: string;
  TURNSTILE_ACTION: string;
}
export interface ApiEnv {
  Bindings: ApiBindings;
  Variables: {
    member: Member;
    sessionToken: string;
    sessionExpires: number;
    staffId: string;
    gate: { deviceId: string; performanceId: string };
  };
}

const problems = {
  not_admitted: [401, "購入を始めるには入場が必要です"],
  seat_taken: [409, "選んだ席は先に押さえられました"],
  sold_out: [409, "希望枚数を確保できません"],
  limit_exceeded: [422, "この日程の購入上限を超えています"],
  sale_paused: [503, "新しい購入の受付を一時停止しています"],
  sale_conflict: [409, "日程の現在の状態では販売を切り替えられません"],
  order_conflict: [409, "注文の現在の状態では決済を開始できません"],
  invalid_input: [400, "入力を確認してください"],
  unauthenticated: [401, "ログインが必要です"],
  device_unauthenticated: [401, "入場口の端末を認証できません"],
  invalid_code: [401, "ログインコードを確認できません"],
  forbidden: [403, "この操作は許可されていません"],
  not_found: [404, "見つかりません"],
  too_large: [413, "入力が大きすぎます"],
  json_required: [415, "JSON で送信してください"],
  key_conflict: [422, "同じ冪等キーが別の要求に使われています"],
  rate_limited: [429, "時間をおいてお試しください"],
  internal_error: [500, "処理を完了できませんでした"],
  unavailable: [503, "一時的に利用できません"],
} as const;
type ProblemCode = keyof typeof problems;

export class ApiError extends Error {
  readonly code: ProblemCode;
  readonly retryAfter?: number;
  constructor(code: ProblemCode, retryAfter?: number) {
    super(code);
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function problem(code: ProblemCode, detail?: { unavailableSeats: string[]; availableSeats: string[] }) {
  const [status, title] = problems[code];
  const headers = new Headers({ "Content-Type": "application/problem+json", "Cache-Control": "private, no-store" });
  if (status === 429 || status === 503) headers.set("Retry-After", status === 429 ? "60" : "5");
  return new Response(
    JSON.stringify({ type: "/problems/" + code.replaceAll("_", "-"), title, status, code, ...detail }),
    {
      status,
      headers,
    },
  );
}

export function jsonInput<T>(schema: z.ZodType<T>) {
  return validator("json", (value: unknown): T => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new ApiError("invalid_input");
    return parsed.data;
  });
}

export function database<T>(c: Context<ApiEnv>, run: (db: Database) => Promise<T>) {
  if (!c.env.HYPERDRIVE) throw new ApiError("unavailable");
  return withDatabase(c.env.HYPERDRIVE.connectionString, run);
}

const sameOrigin: MiddlewareHandler<ApiEnv> = async (c, next) => {
  if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
    const signedWebhook = c.req.method === "POST" && /^\/api\/webhooks\/payments\/[^/]+$/.test(c.req.path);
    if (!signedWebhook && c.req.header("Origin") !== new URL(c.req.url).origin) throw new ApiError("forbidden");
    if (c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
      throw new ApiError("json_required");
  }
  return next();
};

export function apiRouter() {
  const app = new Hono<ApiEnv>().basePath("/api");
  app.onError((error, c) => {
    let code: ProblemCode = "internal_error";
    if (error instanceof ApiError) code = error.code;
    else if (isOverloaded(error) || error instanceof PaymentUnavailable) code = "unavailable";
    else if (error instanceof HTTPException && error.status === 400) code = "invalid_input";
    const response = problem(code);
    if (error instanceof ApiError && error.retryAfter !== undefined)
      response.headers.set("Retry-After", String(error.retryAfter));
    if (response.status >= 500) logFailure({ http: c, status: response.status }, error);
    return response;
  });
  app.notFound(() => problem("not_found"));
  app.use("*", sameOrigin, bodyLimit({ maxSize: 64 * 1024, onError: () => problem("too_large") }));
  return app;
}
