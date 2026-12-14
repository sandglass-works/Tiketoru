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
import { LOCAL_DATABASE } from "./scripts/db/settings.ts";
import * as entrypoint from "./src/worker/entry.ts" with { type: "cf-worker" };
import * as mockEntry from "./src/worker/mock-entry.ts" with { type: "cf-worker" };

interface Environment {
  readonly mockPayment: boolean;
  /** Cloudflare 上の Worker の名前。 */
  readonly workerName: string;
  readonly localDatabase?: string;
  readonly mail: "log" | "disabled" | "unavailable";
}

/** 環境の一覧。知らない mode は落とす（黙って本番の顔をしない）。 */
const ENVIRONMENTS = {
  development: { workerName: "tiketoru-dev", localDatabase: LOCAL_DATABASE, mail: "log", mockPayment: true },
  test: { workerName: "tiketoru-test", localDatabase: "tiketoru_worker_test", mail: "log", mockPayment: true },
  staging: { workerName: "tiketoru-staging", mail: "disabled", mockPayment: true },
  production: { workerName: "tiketoru", mail: "unavailable", mockPayment: false },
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

/** @public cf が環境ごとの設定を読む。 */
export default defineConfig(({ mode }) => {
  const environment = ENVIRONMENTS[environmentOf(mode)];
  const local = "localDatabase" in environment;
  const namespace = local ? "1" : process.env["MEMBER_LIMIT_NAMESPACE"];
  const paymentName = environment.workerName + "-payment-events";
  const outboxName = environment.workerName + "-outbox";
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
      name: environment.workerName,
      compatibilityDate: "2026-12-08",
      ...(environment.mockPayment
        ? {
            entrypoint: mockEntry,
            exports: { ...sharedExports, MockPayment: exports.durableObject({ storage: "sqlite" }) },
          }
        : { entrypoint, exports: sharedExports }),
      triggers: [
        triggers.scheduled({ schedule: "* * * * *" }),
        ...[paymentName, outboxName].map((name) =>
          triggers.queue({ name, deadLetterQueue: name + "-dlq", maxRetries: 10, maxBatchTimeout: 1 }),
        ),
      ],
      env: {
        SETTLEMENT_QUEUES: bindings.json({ payments: paymentName, outbox: outboxName }),
        PAYMENT_EVENTS: bindings.queue<PaymentMessage>({ name: paymentName }),
        OUTBOX_QUEUE: bindings.queue<{ outboxId: string }>({ name: outboxName }),
        TICKET_KEYS: bindings.secret(),
        GATE_DEVICES: bindings.secret(),
        ADMISSION_KEYS: local
          ? bindings.text(JSON.stringify([{ kid: "local", secret: randomBytes(32).toString("base64url") }]))
          : bindings.secret(),
        QUEUE_TURNSTILE_ACTION: bindings.text(local ? "" : "queue"),
        PAYMENT_LIMITS: bindings.text(process.env["PAYMENT_LIMITS"] ?? "{}"),
        ...(environment.mockPayment
          ? {
              MOCK_PAYMENT_OPTIONS: bindings.text(process.env["MOCK_PAYMENT_OPTIONS"] ?? "{}"),
              MOCK_WEBHOOK_SECRET: local ? bindings.text(randomBytes(32).toString("base64url")) : bindings.secret(),
            }
          : {}),
        MAIL_MODE: bindings.text(environment.mail),
        TURNSTILE_HOSTNAME: bindings.text(local ? "example.com" : (process.env["TURNSTILE_HOSTNAME"] ?? "")),
        TURNSTILE_ACTION: bindings.text(local ? "" : "login"),
        // Siteverify の公式テスト鍵は開発とテストだけで使う。
        TURNSTILE_SECRET: local ? bindings.text("1x0000000000000000000000000000000AA") : bindings.secret(),
        LOGIN_CODE_SECRET: local ? bindings.text(randomBytes(32).toString("base64url")) : bindings.secret(),
        ...(namespace ? { MEMBER_LIMIT: bindings.rateLimit({ namespace, simple: { limit: 60, period: 60 } }) } : {}),
        ...(local
          ? {
              HYPERDRIVE: bindings.hyperdrive({
                id: "local",
                // 手元専用の trust 認証。接続文字列のパスワード欄は開発ランタイムが必須とする。
                dev: {
                  connectionString: `postgresql://tiketoru_app:unused@127.0.0.1:5432/${environment.localDatabase}`,
                },
              }),
            }
          : process.env["HYPERDRIVE_ID"]
            ? { HYPERDRIVE: bindings.hyperdrive({ id: process.env["HYPERDRIVE_ID"] }) }
            : {}),
      },
      assets: {
        // 画面の URL はどれも index.html を返し、画面側のルーターが受ける。API は Worker が先に受ける。
        notFoundHandling: "single-page-application",
        runWorkerFirst: ["/api", "/api/*"],
      },
    },
  };
});
