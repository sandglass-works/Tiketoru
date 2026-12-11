/**
 * すべての作業場所（本体のクローンと worktree）で共有している git の状態を書き換える操作を止める。
 *
 * - `git stash` … `refs/stash` は1本の積み上げで、別の作業場所が pop すると他人の退避を自分に当てる。
 *   読むだけの `list`・`show` は通す。退避したい変更はコミットする。
 * - `git config` の書き込み … `.git/config` は共有、`--global` はマシン全体。読むだけの形と、
 *   1コマンドの間だけの `git -c <キー>=<値>` は通す（`core.hooksPath` の付け替えは checks/hook-bypass.ts が止める）。
 *
 * 本体のクローンでのブランチの切り替えは止めない。作業場所を worktree に分ける仕組みがまだ無く、
 * 本体で `main` からブランチを切る運用のため（入れたら、ここに足す）。
 */
import { gitSubcommand } from "../lib/shell.ts";
import type { Check } from "../lib/types.ts";

const STASH_REASON =
  "`git stash` は全部の作業場所で共有している（`refs/stash` は1本の積み上げ）。別の作業場所が pop すると他人の退避を当ててしまう。" +
  "退避したい変更はコミットする。読むだけの `git stash list` / `git stash show` は使える。";
const CONFIG_REASON =
  "`git config` の書き込みは全部の作業場所に効く（`.git/config` は共有・`--global` はマシン全体）。" +
  "1コマンドの間だけなら `git -c <キー>=<値> <コマンド>`、設定そのものを変えるなら人に頼む。読むだけの `git config --get <キー>` は使える。";

const CONFIG_READ = new Set([
  "--get",
  "--get-all",
  "--get-regexp",
  "--get-urlmatch",
  "--list",
  "-l",
  "--show-origin",
  "--show-scope",
  "--name-only",
]);
const CONFIG_WRITE = new Set([
  "--unset",
  "--unset-all",
  "--add",
  "--replace-all",
  "--rename-section",
  "--remove-section",
  "-e",
  "--edit",
]);
/** 値を取る `git config` のオプション（キーと値の数え間違いを防ぐ）。 */
const CONFIG_VALUE_FLAGS = new Set(["--file", "-f", "--blob", "--type", "--default", "--comment"]);

export const sharedGitCheck: Check = ({ commands }) => {
  for (const command of commands ?? []) {
    const git = gitSubcommand(command);
    if (!git) continue;
    if (git.sub === "stash" && !["list", "show"].includes(git.args[0] ?? "")) return STASH_REASON;
    if (git.sub === "config" && writesConfig(git.args)) return CONFIG_REASON;
  }
  return undefined;
};

function writesConfig(args: readonly string[]): boolean {
  if (["set", "unset", "rename-section", "remove-section", "edit"].includes(args[0] ?? "")) return true;
  if (["get", "list"].includes(args[0] ?? "")) return false;
  if (args.some((a) => CONFIG_WRITE.has(a))) return true;
  if (args.some((a) => CONFIG_READ.has(a))) return false;
  // `git config <キー> <値>` の書き込み。オプション（`--global` など）とその値は数えない。
  let words = 0;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] ?? "";
    if (CONFIG_VALUE_FLAGS.has(a)) i += 1;
    else if (!a.startsWith("-")) words += 1;
  }
  return words >= 2;
}
