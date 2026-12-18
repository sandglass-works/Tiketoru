/**
 * worktree のスクリプトのテスト（*.shell.test.ts）が使う一時リポジトリ。テスト専用。
 *
 * **このリポジトリ自身には当てない。** 毎回、一時ディレクトリに origin（bare）とメインのクローンを作り、そこで回す
 * （判定を間違えたスクリプトが、テストを走らせている worktree を消した実例がある）。
 * GitHub には繋がない。gh は PR の一覧を返すだけの偽物、依存の install は `WT_INSTALL` で差し替える。
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { CHILD_TIMEOUT_MS, childEnv, WT_NEW_TIMEOUT_MS } from "../../tests/lib/child-env.ts";
import { REPO_ROOT } from "../../tests/lib/sources.ts";
import { onTestFinished } from "vitest";
import { PORT_FILE } from "./layout.ts";

export const CLI = join(REPO_ROOT, "scripts/worktree/cli.ts");
export const POST_MERGE = join(REPO_ROOT, ".husky/post-merge");
export const POST_REWRITE = join(REPO_ROOT, ".husky/post-rewrite");
const ID = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
/** husky の代わり。その worktree に `.husky/_/pre-push` を作る。 */
const INSTALL = "mkdir -p .husky/_ && printf '#!/bin/sh\\n' > .husky/_/pre-push && chmod +x .husky/_/pre-push";
export const SLOW = { timeout: 30_000 };

export function run(
  cwd: string,
  cmd: string,
  args: readonly string[],
  extra: Record<string, string> = {},
  input?: string,
  timeout = CHILD_TIMEOUT_MS,
) {
  const started = performance.now();
  const r = spawnSync(cmd, args, {
    cwd,
    env: childEnv({
      ...ID,
      WT_INSTALL: INSTALL,
      WT_GH: join(import.meta.dirname, "fixture-gh.sh"),
      WT_TEST_PRS: "[]",
      ...extra,
      PATH: [join(import.meta.dirname, "fixtures"), extra["PATH"] ?? process.env.PATH].join(delimiter),
    }),
    encoding: "utf8",
    timeout,
    ...(input === undefined ? {} : { input }),
  });
  const elapsedMs = Math.round(performance.now() - started);
  if (r.error) {
    const operation = cmd === process.execPath ? args[1] : cmd;
    const reason = "code" in r.error && r.error.code === "ETIMEDOUT" ? "打ち切り" : "起動失敗";
    throw new Error(`${operation} の子プロセスを実行できません（${reason}、${elapsedMs}ms、制限 ${timeout}ms）`, {
      cause: r.error,
    });
  }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, elapsedMs };
}

export function git(cwd: string, ...args: string[]): string {
  const r = run(cwd, "git", args);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

export const cli = (cwd: string, args: readonly string[], extra: Record<string, string> = {}, input?: string) => {
  const isNew = args[0] === "new";
  const r = run(cwd, process.execPath, [CLI, ...args], extra, input, isNew ? WT_NEW_TIMEOUT_MS : CHILD_TIMEOUT_MS);
  if (isNew && r.status === 0) {
    onTestFinished(({ task }) => {
      task.meta.wtNewMs = Math.max(task.meta.wtNewMs ?? 0, r.elapsedMs);
    });
  }
  return r;
};

/** origin（bare）と、それを clone したメインの作業場所。 */
export function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "wt-")));
  const origin = join(base, "origin.git");
  const main = join(base, "app");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, main);
  writeFileSync(join(main, ".gitignore"), `.claude/worktrees/\n/${PORT_FILE}\n.dev.vars*\n.husky/_\n`);
  writeFileSync(join(main, "README.md"), "x\n");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "init");
  git(main, "push", "-q", "origin", "main");
  git(main, "config", "core.hooksPath", ".husky/_");
  return { base, main };
}

export const wtPath = (main: string, dir: string) => join(main, ".claude", "worktrees", dir);

/** 作る（`pnpm wt:new` と同じ入口）。 */
export function create(main: string, name: string) {
  const r = cli(main, ["new", name]);
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}
