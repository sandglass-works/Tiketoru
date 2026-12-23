import type { PaymentMessage } from "./src/domain/settlement.ts";
/**
 * Worker の設定。mode（`cf dev` は development、`cf build`・`cf deploy` は production、Vitest は test）で環境を選ぶ。
 *
 * 環境ごとの差はこのファイルの ENVIRONMENTS 1つに置く（「同じ判断を1箇所で」。docs/design/architecture.md の「環境」）。
 * Worker の名前を環境ごとに変え、本番とステージングが同じ Worker を上書きしないようにする。
 * アカウント ID・資源の ID はここに書かない（環境変数で渡す。docs/public-repo.md）。
 */
import { bindings, defineConfig, exports, triggers } from "cf/config";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { readDevPort } from "./scripts/worktree/layout.ts";
import { localTarget, settlementQueues } from "./scripts/ops/target.ts";
import * as opsEntry from "./src/worker/ops-entry.ts" with { type: "cf-worker" };
import { LOCAL_DATABASE } from "./scripts/db/settings.ts";
import * as entrypoint from "./src/worker/entry.ts" with { type: "cf-worker" };
import * as mockEntry from "./src/worker/mock-entry.ts" with { type: "cf-worker" };
import * as loadEntry from "./src/worker/load-entry.ts" with { type: "cf-worker" };

interface Environment {
  readonly ops?: boolean;
  readonly loadTest?: boolean;
  readonly mockPayment: boolean;
  readonly traceRate: number;
  readonly stripeMode?: "sandbox" | "live";
  /** Cloudflare 上の Worker の名前。 */
  readonly workerName: string;
  readonly localDatabase?: string;
  readonly mail: "log" | "disabled" | "send";
}

/** 環境の一覧。知らない mode は落とす（黙って本番の顔をしない）。 */
const ENVIRONMENTS = {
  development: {
    ops: true,
    loadTest: true,
    traceRate: 1,
    workerName: "tiketoru-dev",
    localDatabase: LOCAL_DATABASE,
    mail: "log",
    mockPayment: true,
  },
  test: {
    traceRate: 1,
    workerName: "tiketoru-test",
    localDatabase: "tiketoru_worker_test",
    mail: "log",
    mockPayment: true,
  },
  staging: { traceRate: 1, workerName: "tiketoru-staging", mail: "disabled", mockPayment: true, stripeMode: "sandbox" },
  production: { traceRate: 0.01, workerName: "tiketoru", mail: "send", mockPayment: false, stripeMode: "live" },
} as const satisfies Record<string, Environment>;

type EnvironmentName = keyof typeof ENVIRONMENTS;

/**
 * mode から環境を決める。mode を持たない呼び出し（API のコマンド）は development に倒す。
 * 本番になるのは mode が production と書かれたときだけ。
 */
function environmentOf(mode: string | undefined): EnvironmentName {
  const name = mode ?? "development";
  if (!isEnvironmentName(name)) {
    throw new Error(`知らない mode です: ${name}（使えるのは ${Object.keys(ENVIRONMENTS).join(" / ")}）`);
  }
  return name;
}

function isEnvironmentName(name: string): name is EnvironmentName {
  return Object.hasOwn(ENVIRONMENTS, name);
}

function requiredSetting(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`環境変数 ${name} が必要です`);
  return value;
}

// Vite は設定の依存先を配信禁止にするため、Worker が読む決済モジュールをここで読み込まない。
function stripeReturnOrigin(required: boolean): string {
  const url = URL.parse(process.env["STRIPE_RETURN_ORIGIN"] ?? "");
  if (url?.protocol === "https:" && !url.username && !url.password) return url.origin;
  if (required) throw new Error("環境変数 STRIPE_RETURN_ORIGIN に認証情報を含まない HTTPS のオリジンが必要です");
  return "";
}

/** @public cf が環境ごとの設定を読む。 */
export default defineConfig(({ mode }) => {
  const environment = ENVIRONMENTS[environmentOf(mode)];
  const loadTest = "loadTest" in environment && process.env["TIKETORU_LOAD_TEST"] === "1";
  const drill = "ops" in environment && environment.ops && process.env["TIKETORU_OPS"] === "1";
  if (drill && loadTest) throw new Error("運用演習と負荷試験は同時に実行できません");
  const ops = drill ? localTarget() : undefined;
  const loadScenario = loadTest ? (process.env["TIKETORU_LOAD_SCENARIO"] ?? "s3") : undefined;
  const workerName = loadTest
    ? environment.workerName + "-load-" + (readDevPort(process.cwd()) ?? "local")
    : (ops?.target.worker ?? environment.workerName);
  const local = "localDatabase" in environment;
  const sender = environment.mail === "send" ? requiredSetting("MAIL_FROM") : undefined;
  if (sender && !z.email().safeParse(sender).success) throw new Error("MAIL_FROM に送信元のアドレスが1つ必要です");
  const stripeMode = "stripeMode" in environment ? environment.stripeMode : undefined;
  const provider =
    stripeMode === "live" || (stripeMode === "sandbox" && process.env["PAYMENT_PROVIDER"] === "stripe")
      ? "stripe"
      : "mock";
  const { payments: paymentName, outbox: outboxName } = settlementQueues(workerName);
  const sharedExports = {
    ProviderGate: exports.durableObject({ storage: "sqlite" }),
    QueueShard: exports.durableObject({ storage: "sqlite" }),
    QueueCoordinator: exports.durableObject({ storage: "sqlite" }),
    ShopperSession: exports.durableObject({ storage: "sqlite" }),
    SeatSection: exports.durableObject({ storage: "sqlite" }),
    StockPool: exports.durableObject({ storage: "sqlite" }),
  };
  return {
    worker: {
      name: workerName,
      compatibilityDate: "2026-12-08",
      // どの環境も、出しただけでは外から開けない。公開するときに開ける入口は docs/deploy.md「公開の入口」。
      workersDev: false,
      previewUrls: false,
      ...(environment.mockPayment
        ? {
            entrypoint: loadTest ? loadEntry : ops ? opsEntry : mockEntry,
            exports: { ...sharedExports, MockPayment: exports.durableObject({ storage: "sqlite" }) },
          }
        : { entrypoint, exports: sharedExports }),
      observability: {
        enabled: true,
        redactQueryString: true,
        logs: { enabled: true, invocationLogs: false },
        traces: { enabled: true, headSamplingRate: environment.traceRate },
      },
      triggers: [
        triggers.scheduled({ schedule: "* * * * *" }),
        ...[paymentName, outboxName].flatMap((name) => [
          triggers.queue({
            name,
            deadLetterQueue: name + "-dlq",
            ...(ops ? { maxBatchSize: 1, maxRetries: 1 } : { maxRetries: 10 }),
            maxBatchTimeout: 1,
          }),
          ...(loadTest || ops ? [triggers.queue({ name: name + "-dlq", maxBatchTimeout: 1 })] : []),
        ]),
      ],
      env: {
        ...(ops ? { OPS_TARGET: bindings.json(ops.target), OPS_DLQ: bindings.kv() } : {}),
        BUSINESS_METRICS: bindings.analyticsEngineDataset({
          name: workerName.replaceAll("-", "_") + "_business",
        }),
        LOCAL_METRICS_LOG: bindings.json(local),
        SETTLEMENT_QUEUES: bindings.json({ payments: paymentName, outbox: outboxName }),
        PAYMENT_EVENTS: bindings.queue<PaymentMessage>({ name: paymentName }),
        OUTBOX_QUEUE: bindings.queue<{ outboxId: string }>({ name: outboxName }),
        TICKET_KEYS: bindings.secret(),
        STAFF_AUTH_MODE: bindings.text(local ? "local" : "access"),
        STAFF_GRANTS: bindings.secret(),
        ...(local
          ? { STAFF_LOCAL_AUTH: bindings.secret() }
          : {
              STAFF_ACCESS_ISSUER: bindings.text(process.env["STAFF_ACCESS_ISSUER"] ?? ""),
              STAFF_ACCESS_AUDIENCE: bindings.text(process.env["STAFF_ACCESS_AUDIENCE"] ?? ""),
            }),
        GATE_DEVICES: bindings.secret(),
        ADMISSION_KEYS: local
          ? bindings.text(JSON.stringify([{ kid: "local", secret: randomBytes(32).toString("base64url") }]))
          : bindings.secret(),
        QUEUE_TURNSTILE_ACTION: bindings.text(local ? "" : "queue"),
        PAYMENT_PROVIDER: bindings.text(provider),
        ...(stripeMode
          ? {
              STRIPE_MODE: bindings.text(stripeMode),
              STRIPE_LIMITS: bindings.text(process.env["STRIPE_LIMITS"] ?? "{}"),
              STRIPE_SECRET_KEY: bindings.secret(),
              STRIPE_WEBHOOK_SECRET: bindings.secret(),
              STRIPE_RETURN_ORIGIN: bindings.text(stripeReturnOrigin(provider === "stripe")),
            }
          : {}),
        PAYMENT_LIMITS: bindings.text(process.env["PAYMENT_LIMITS"] ?? "{}"),
        ...(environment.mockPayment
          ? {
              MOCK_PAYMENT_OPTIONS: bindings.text(process.env["MOCK_PAYMENT_OPTIONS"] ?? "{}"),
              MOCK_WEBHOOK_SECRET: local ? bindings.text(randomBytes(32).toString("base64url")) : bindings.secret(),
            }
          : {}),
        ...(loadScenario ? { LOAD_SCENARIO: bindings.text(loadScenario) } : {}),
        ...(sender
          ? { EMAIL: bindings.sendEmail({ allowedSenderAddresses: [sender] }), MAIL_FROM: bindings.text(sender) }
          : {}),
        MAIL_MODE: bindings.text(loadScenario === "s8-mail" ? "unavailable" : environment.mail),
        TURNSTILE_HOSTNAME: bindings.text(local ? "example.com" : requiredSetting("TURNSTILE_HOSTNAME")),
        TURNSTILE_SITE_KEY: bindings.text(local ? "" : requiredSetting("TURNSTILE_SITE_KEY")),
        TURNSTILE_ACTION: bindings.text(local ? "" : "login"),
        // Siteverify の公式テスト鍵は開発とテストだけで使う。
        TURNSTILE_SECRET: local ? bindings.text("1x0000000000000000000000000000000AA") : bindings.secret(),
        LOGIN_CODE_SECRET: local ? bindings.text(randomBytes(32).toString("base64url")) : bindings.secret(),
        MEMBER_LIMIT: bindings.rateLimit({
          namespace: local ? "1" : requiredSetting("MEMBER_LIMIT_NAMESPACE"),
          simple: { limit: loadScenario === "s9" ? 6 : 60, period: 60 },
        }),
        HYPERDRIVE: bindings.hyperdrive(
          local
            ? {
                id: "local",
                // 手元専用の trust 認証。接続文字列のパスワード欄は開発ランタイムが必須とする。
                dev: {
                  connectionString:
                    ops?.connectionString ??
                    `postgresql://tiketoru_app:unused@127.0.0.1:5432/${environment.localDatabase}`,
                },
              }
            : { id: requiredSetting("HYPERDRIVE_ID") },
        ),
      },
      assets: {
        // 画面の URL はどれも index.html を返し、画面側のルーターが受ける。API は Worker が先に受ける。
        notFoundHandling: "single-page-application",
        runWorkerFirst: ["/api", "/api/*"],
      },
    },
  };
});
