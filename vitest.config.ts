/**
 * テストの層。どの層で走るかはファイルの拡張子だけで決める（置き場で迷わせない）。表と流す時機は docs/testing.md。
 *
 *   `*.test.ts`          … node。ロジックと走査テスト。`pnpm test`
 *   `*.workers.test.ts`  … workers。Workers の実行環境（workerd）の上。cloudflare.config.ts の mode `test` を読む。`pnpm test`
 *   `*.shell.test.ts`    … shell。git のフックやスクリプトを子プロセスごと起こすもの。`pnpm test:shell`（VITEST_SHELL=1 のときだけ組む）
 *   `*.test.tsx`         … 実ブラウザ（予約。画面のテストを書く段で組む。#17）
 *   `*.db.test.ts`       … 実 DB（予約。DB を作る段で組み、VITEST_DB=1 のときだけ動かす。#18）
 *
 * 予約の拡張子のファイルを置くと、組まれずに黙って飛ばされる前に tests/test-layers.test.ts が落とす。
 */
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/** 各層の拡張子。tests/test-layers.test.ts がここを読み、どのテストファイルもちょうど1つの層に入ることを確かめる。 */
export const LAYERS = {
  node: "**/*.test.ts",
  workers: "**/*.workers.test.ts",
  shell: "**/*.shell.test.ts",
} as const;

/** まだ組んでいない層の拡張子と、組む段。 */
export const RESERVED_LAYERS = {
  browser: { include: "**/*.test.tsx", when: "画面のテストを書く段（#17）" },
  db: { include: "**/*.db.test.ts", when: "DB を作る段（#18）" },
} as const;

const SHELL = Boolean(process.env["VITEST_SHELL"]);

/** vitest の glob は `.` で始まるディレクトリにも入るので、タスクごとの worktree（別ブランチの写し）を外す。 */
export const EXCLUDE = ["**/node_modules/**", ".claude/worktrees/**", "scratch/**", "personal-memos/**", "dist/**"];

/** 他の層の拡張子。node の `*.test.ts` はこれらにも当たるので外す。 */
const OTHER_LAYERS = [LAYERS.workers, LAYERS.shell, RESERVED_LAYERS.db.include];

export default defineConfig({
  test: {
    env: { TZ: "UTC" },
    // 手元は本数で絞る（ゲートの中では test と test:shell が別のプロセスで同時に走り、`%` はプロセスごとの上限になる）。
    // CI は絞らない。
    maxWorkers: process.env["CI"] ? "100%" : 4,
    projects: [
      { extends: true, test: { name: "node", include: [LAYERS.node], exclude: [...EXCLUDE, ...OTHER_LAYERS] } },
      {
        extends: true,
        plugins: [cloudflareTest({ config: true })],
        test: { name: "workers", include: [LAYERS.workers], exclude: EXCLUDE },
      },
      ...(SHELL ? [{ extends: true, test: { name: "shell", include: [LAYERS.shell], exclude: EXCLUDE } }] : []),
    ],
  },
});
