/**
 * すべての作業場所（本体のクローンと worktree）で共有している git の状態を書き換える操作を止める。
 *
 * - `git stash` … `refs/stash` は1本の積み上げで、別の作業場所が pop すると他人の退避を自分に当てる。
 *   読むだけの `list`・`show` は通す。退避したい変更はコミットする。
 * - `git config` の書き込み … `.git/config` は共有、`--global` はマシン全体。読むだけの形と、
 *   1コマンドの間だけの `git -c <キー>=<値>` は通す（`core.hooksPath` の付け替えは checks/hook-bypass.ts が止める）。
 *
 * - 本体のクローンでのブランチの切り替え（`git switch`・`git checkout <ブランチ>`・`gh pr checkout`）…
 *   本体は全部のセッションの足場で、切り替えるとそこで作業している別のセッションのファイルが入れ替わる。
 *   作業はタスクごとの worktree で行う（docs/worktree.md）。通すのは worktree の中での切り替え・本体で `main` へ戻ること・
 *   ファイルを戻す `git checkout -- <パス>`。どこで走るかは前にある `cd` と `git -C` を辿って決め、分からなければ通す。
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { workTreeOf } from "../lib/repo.ts";
import { gitSubcommand, gitWorkDir, positionalArgs, verbOf } from "../lib/shell.ts";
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

const SWITCH_REASON =
  "本体のクローンでのブランチの切り替えは止めている（本体は全部のセッションの足場で、切り替えると別のセッションのファイルが入れ替わる）。" +
  "作業は skill `start` のとおり、タスクごとの worktree を作って入る（`EnterWorktree` に name を渡す。Codex は `pnpm wt:new <名前>`）。" +
  "本体を main へ戻す `git switch main` と、ファイルを戻す `git checkout -- <パス>` は使える。";

/** 本体の既定のブランチ（ここへ戻るのは通す）。 */
const MAIN_BRANCH = "main";
/** `git switch` で、main 以外へ移るか新しいブランチを作るオプション。 */
const SWITCH_AWAY = new Set(["-c", "-C", "--create", "--force-create", "--orphan", "-d", "--detach"]);
/** `git checkout` で、新しいブランチを作るか HEAD を外すオプション。 */
const CHECKOUT_AWAY = new Set(["-b", "-B", "--orphan", "--detach"]);

export const sharedGitCheck: Check = ({ commands }) => {
  for (const command of commands ?? []) {
    if (verbOf(command) === "gh" && positionalArgs(command).slice(0, 2).join(" ") === "pr checkout") {
      if (inMainClone(command.cwd)) return SWITCH_REASON;
      continue;
    }
    const git = gitSubcommand(command);
    if (!git) continue;
    if (git.sub === "stash" && !["list", "show"].includes(git.args[0] ?? "")) return STASH_REASON;
    if (git.sub === "config" && writesConfig(git.args)) return CONFIG_REASON;
    if (git.sub === "switch" || git.sub === "checkout") {
      const dir = gitWorkDir(command, git.dir);
      if (inMainClone(dir) && switchesAway(git.sub, git.args, dir ?? "")) return SWITCH_REASON;
    }
  }
  return undefined;
};

/** 本体のクローンの中か。場所が分からなければ false（判定できないものは通す）。 */
function inMainClone(dir: string | undefined): boolean {
  return dir !== undefined && workTreeOf(dir)?.isMainClone === true;
}

/** main 以外のブランチへ移るか（新しく作る・HEAD を外すを含む）。ファイルを戻すだけなら false。 */
function switchesAway(sub: string, args: readonly string[], dir: string): boolean {
  if (sub === "checkout" && args.includes("--")) return false;
  const away = sub === "switch" ? SWITCH_AWAY : CHECKOUT_AWAY;
  // `-cfoo` のようにくっつけた短い形も拾う。
  if (args.some((a) => [...away].some((f) => a === f || (f.length === 2 && a.startsWith(f))))) return true;
  // `-` は「前のブランチ」。
  const targets = args.filter((a) => a === "-" || !a.startsWith("-"));
  const [target] = targets;
  if (target === undefined || (targets.length === 1 && target === MAIN_BRANCH)) return false;
  // `git checkout <パス>` はファイルを戻す。在るパスだけを並べたものは通す（綴りだけではブランチと見分けられない）。
  return !(sub === "checkout" && targets.every((t) => existsSync(resolve(dir, t))));
}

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
