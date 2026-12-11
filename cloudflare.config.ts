/**
 * Worker の設定。mode（`cf dev` は development、`cf build`・`cf deploy` は production、Vitest は test）で環境を選ぶ。
 *
 * 環境ごとの差はこのファイルの ENVIRONMENTS 1つに置く（「同じ判断を1箇所で」。docs/design/architecture.md の「環境」）。
 * Worker の名前を環境ごとに変え、本番とステージングが同じ Worker を上書きしないようにする。
 * アカウント ID・資源の ID はここに書かない（環境変数で渡す。docs/public-repo.md）。
 */
import { bindings, defineConfig } from "cf/config";
import { LOCAL_DATABASE } from "./scripts/db/settings.ts";
import * as entrypoint from "./src/worker/index.ts" with { type: "cf-worker" };

interface Environment {
  /** Cloudflare 上の Worker の名前。 */
  readonly workerName: string;
  readonly localDatabase?: string;
}

/** 環境の一覧。知らない mode は落とす（黙って本番の顔をしない）。 */
const ENVIRONMENTS = {
  development: { workerName: "tiketoru-dev", localDatabase: LOCAL_DATABASE },
  test: { workerName: "tiketoru-test", localDatabase: "tiketoru_worker_test" },
  staging: { workerName: "tiketoru-staging" },
  production: { workerName: "tiketoru" },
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
  return {
    worker: {
      name: environment.workerName,
      compatibilityDate: "2026-12-08",
      entrypoint,
      env:
        "localDatabase" in environment
          ? {
              HYPERDRIVE: bindings.hyperdrive({
                id: "local",
                // 手元専用の trust 認証。接続文字列のパスワード欄は開発ランタイムが必須とする。
                dev: {
                  connectionString: `postgresql://tiketoru_app:unused@127.0.0.1:5432/${environment.localDatabase}`,
                },
              }),
            }
          : {},
      assets: {
        // 画面の URL はどれも index.html を返し、画面側のルーターが受ける。API は Worker が先に受ける。
        notFoundHandling: "single-page-application",
        runWorkerFirst: ["/api", "/api/*"],
      },
    },
  };
});
