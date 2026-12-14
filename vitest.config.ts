/**
 * テストの層。どの層で走るかはファイルの拡張子だけで決める（置き場で迷わせない）。表と流す時機は docs/testing.md。
 *
 *   `*.test.ts`          … node。ロジックと走査テスト。`pnpm test`
 *   `*.workers.test.ts`  … workers。Workers の実行環境（workerd）の上。cloudflare.config.ts の mode `test` を読む。`pnpm test`
 *   `*.shell.test.ts`    … shell。git のフックやスクリプトを子プロセスごと起こすもの。`pnpm test:shell`（VITEST_SHELL=1 のときだけ組む）
 *   `*.test.tsx`         … Playwright の Chromium で画面を描く。`pnpm test`
 *   `*.db.test.ts`       … 実 PostgreSQL。VITEST_DB=1 のときだけ組む。
 */
import { rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { playwright } from "@vitest/browser-playwright";
import react from "@vitejs/plugin-react";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { launchLanguage, contextLanguage, viewport } from "./scripts/browser/config.ts";
import { configDefaults, defineConfig } from "vitest/config";
import { gateTimings } from "./tests/lib/gate-timings.ts";

/** 各層の拡張子。tests/test-layers.test.ts がここを読み、どのテストファイルもちょうど1つの層に入ることを確かめる。 */
export const LAYERS = {
  node: "**/*.test.ts",
  workers: "**/*.workers.test.ts",
  shell: "**/*.shell.test.ts",
  browser: "**/*.test.tsx",
  db: "**/*.db.test.ts",
} as const;

const browserCache = join(import.meta.dirname, "node_modules/.vite", `browser-${process.pid}`);

// test と test:shell が同時に動く。2プロセスの合計を保ち、件数の多い通常テストに多く割り当てる。
const totalWorkers = 2 * Math.min(4, availableParallelism());
const shellWorkers = Math.max(1, totalWorkers / 2 - 1);
const SHELL = Boolean(process.env["VITEST_SHELL"]);
const timingFile = process.env["GATE_TIMING_FILE"];

/** vitest の glob は `.` で始まるディレクトリにも入るので、タスクごとの worktree（別ブランチの写し）を外す。 */
export const EXCLUDE = ["**/node_modules/**", ".claude/worktrees/**", "scratch/**", "personal-memos/**", "dist/**"];

/** 他の層の拡張子。node の `*.test.ts` はこれらにも当たるので外す。 */
const OTHER_LAYERS = [LAYERS.workers, LAYERS.shell, LAYERS.db];

export default defineConfig({
  test: {
    env: { TZ: "UTC" },
    ...(timingFile && {
      reporters: [...configDefaults.reporters, gateTimings(timingFile)],
    }),
    maxWorkers: SHELL ? shellWorkers : totalWorkers - shellWorkers,
    projects: [
      { extends: true, test: { name: "node", include: [LAYERS.node], exclude: [...EXCLUDE, ...OTHER_LAYERS] } },
      {
        extends: true,
        plugins: [
          cloudflareTest(({ inject }) => {
            const url = inject("workerDatabaseUrl");
            return { config: true, ...(url ? { miniflare: { hyperdrives: { HYPERDRIVE: url } } } : {}) };
          }),
        ],
        test: {
          name: "workers",
          include: [LAYERS.workers],
          exclude: EXCLUDE,
          provide: { workerDatabaseUrl: null },
          ...(process.env["VITEST_DB"] === "1" ? { globalSetup: ["./tests/db/global-setup.ts"] } : {}),
        },
      },
      {
        extends: true,
        cacheDir: browserCache,
        optimizeDeps: { force: true },
        plugins: [
          react(),
          {
            name: "remove-browser-test-cache",
            closeBundle: () => rm(browserCache, { recursive: true, force: true }),
          },
        ],
        test: {
          name: "browser",
          include: [LAYERS.browser],
          exclude: EXCLUDE,
          setupFiles: ["./tests/browser/setup.ts"],
          css: true,
          browser: {
            enabled: true,
            headless: true,
            screenshotFailures: false,
            provider: playwright({
              launchOptions: launchLanguage(),
              contextOptions: contextLanguage("UTC"),
            }),
            instances: [{ browser: "chromium", name: "browser", viewport }],
            screenshotDirectory: join(import.meta.dirname, "screenshots"),
          },
        },
      },
      ...(process.env["VITEST_DB"] === "1"
        ? [
            {
              extends: true,
              test: { name: "db", include: [LAYERS.db], exclude: EXCLUDE, globalSetup: ["./tests/db/global-setup.ts"] },
            },
          ]
        : []),
      ...(SHELL ? [{ extends: true, test: { name: "shell", include: [LAYERS.shell], exclude: EXCLUDE } }] : []),
    ],
  },
});
