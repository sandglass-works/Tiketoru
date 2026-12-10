/**
 * リポジトリの道具（公開の見張り・フック・走査テスト）のテスト。層は拡張子だけで決める。
 *
 *   `*.test.ts`        … node（ロジックと走査テスト）。`pnpm test`
 *   `*.shell.test.ts`  … git のフックやスクリプトを子プロセスごと起こすもの。`pnpm test:shell`（VITEST_SHELL=1 のときだけ組む）
 */
import { defineConfig } from "vitest/config";

const SHELL = Boolean(process.env["VITEST_SHELL"]);

/** vitest の glob は `.` で始まるディレクトリにも入るので、タスクごとの worktree（別ブランチの写し）を外す。 */
const EXCLUDE = ["**/node_modules/**", ".claude/worktrees/**", "scratch/**", "personal-memos/**", "dist/**"];

export default defineConfig({
  test: {
    env: { TZ: "UTC" },
    projects: [
      {
        extends: true,
        test: { name: "node", include: ["**/*.test.ts"], exclude: [...EXCLUDE, "**/*.shell.test.ts"] },
      },
      ...(SHELL ? [{ extends: true, test: { name: "shell", include: ["**/*.shell.test.ts"], exclude: EXCLUDE } }] : []),
    ],
  },
});
