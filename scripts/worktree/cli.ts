/**
 * タスクごとの git worktree の入口。package.json の `wt:*`・`dev:stop` と、Claude Code のフック（run.sh 経由）が呼ぶ。
 *
 *   new [<名前>]           … 作って用意する。名前が無ければ標準入力の JSON（WorktreeCreate フック）の name / cwd を読む。
 *                            **stdout には worktree の絶対パスだけを出す**（フックの契約）
 *   setup [<パス>]         … 用意だけやり直す（冪等）
 *   rm [<パス|名前>]       … 1本消す。名前が無ければ標準入力の JSON（WorktreeRemove フック）の worktree_path を読む
 *   prune [--dry-run] [--no-fetch] … マージ済みと削除済み worktree の Docker 資源を片づける
 *   dev-stop               … いまの作業場所の dev サーバーだけを止める（名前一致では止めない）
 *
 * 失敗は理由を stderr に出して 1 で終わる（WorktreeCreate は 0 以外なら worktree へ入らない）。全体は docs/worktree.md。
 */
import { reapBrowsers } from "../browser/processes.ts";
import { readFileSync } from "node:fs";
import { parseCliArgs, CliArgsError } from "../lib/args.ts";
import { createWorktree } from "./create.ts";
import { mainRootOf, say, topOf, WorktreeError } from "./git.ts";
import { prune } from "./prune.ts";
import { removeWorktree, stopDevServer } from "./remove.ts";
import { setupWorktree } from "./setup.ts";

const USAGE = "使い方: cli.ts new|setup|rm [<名前やパス>] / prune [--dry-run] [--no-fetch] / dev-stop";

/** フックの標準入力（JSON）から項目を読む。端末から呼ばれたら読まない。 */
function hookField(...keys: readonly string[]): { value: string | undefined; cwd: string | undefined } {
  if (process.stdin.isTTY) return { value: undefined, cwd: undefined };
  let input: Record<string, unknown>;
  try {
    input = JSON.parse(readFileSync(0, "utf8")) as Record<string, unknown>;
  } catch {
    return { value: undefined, cwd: undefined };
  }
  const str = (k: string) => (typeof input[k] === "string" && input[k] !== "" ? input[k] : undefined);
  return { value: keys.map(str).find((v) => v !== undefined), cwd: str("cwd") };
}

const pruneOf = (main: string, dryRun = false, fetch = true) =>
  prune({ main, dryRun, fetch, gh: process.env["WT_GH"] ?? "gh" });

function run(argv: readonly string[]): number {
  const [command, ...rest] = argv;
  switch (command) {
    case "new": {
      const { positionals } = parseCliArgs(rest, { options: {}, allowPositionals: true, usage: USAGE });
      const hook = positionals[0] === undefined ? hookField("name") : { value: positionals[0], cwd: undefined };
      if (hook.value === undefined) throw new WorktreeError("名前を渡す（例: pnpm wt:new chore-15-some-task）");
      const path = createWorktree(hook.value, hook.cwd ?? process.cwd(), {
        setup: (p) => setupWorktree(p),
        prune: (main) => pruneOf(main, false, false),
        fetch: true,
      });
      process.stdout.write(`${path}\n`);
      return 0;
    }
    case "setup": {
      const { positionals } = parseCliArgs(rest, { options: {}, allowPositionals: true, usage: USAGE });
      setupWorktree(positionals[0] ?? process.cwd());
      return 0;
    }
    case "rm": {
      const { positionals } = parseCliArgs(rest, { options: {}, allowPositionals: true, usage: USAGE });
      const target = positionals[0] ?? hookField("worktree_path", "path").value;
      if (target === undefined)
        throw new WorktreeError("片づける worktree のパスか名前を渡す（例: pnpm wt:rm 15-some-task）");
      return removeWorktree(target, process.cwd()) ? 0 : 1;
    }
    case "prune": {
      const { values } = parseCliArgs(rest, {
        options: { "dry-run": { type: "boolean" }, "no-fetch": { type: "boolean" } },
        usage: USAGE,
      });
      if (process.env["SKIP_WT_PRUNE"]) return 0;
      pruneOf(mainRootOf(process.cwd()), values["dry-run"] === true, values["no-fetch"] !== true);
      return 0;
    }
    case "dev-stop": {
      parseCliArgs(rest, { options: {}, usage: USAGE });
      const root = topOf(process.cwd());
      const browsers = reapBrowsers(root, false);
      if (browsers.length) say("dev:stop", `ブラウザを止めた（PID: ${browsers.join(" ")}）`);
      const stopped = stopDevServer(root);
      say(
        "dev:stop",
        stopped.length > 0 ? `止めた（PID: ${stopped.join(" ")}）` : "この作業場所の dev サーバーは動いていない",
      );
      return 0;
    }
    default:
      throw new CliArgsError(USAGE);
  }
}

if (import.meta.main) {
  try {
    process.exitCode = run(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof WorktreeError || error instanceof CliArgsError)) throw error;
    console.error(`✗ ${error.message}`);
    process.exitCode = error instanceof CliArgsError ? 2 : 1;
  }
}
