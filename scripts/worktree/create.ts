/**
 * タスクごとの git worktree を**作って使える状態にする**（WorktreeCreate フック・`pnpm wt:new <名前>`）。
 *
 * 入口はこれ1本（Claude Code の `EnterWorktree`・`claude --worktree`・サブエージェントの `isolation: "worktree"` も、
 * Codex が叩く `pnpm wt:new` も）。入口が割れると「片方の経路で作った worktree だけフックも秘密のファイルも無い」が起きる。
 *
 * - 名前の形は layout.ts の parseName。新しいブランチは常に `origin/main` から、上流を付けずに切る（素の push で main へ押し込まない）
 * - 同じ issue を2つの作業場所で持たせない（同じブランチは git が断るが、種類や slug 違いの別ブランチは通るので番号で見る）
 * - 冪等。途中で止まっても、同じ名前でもう一度呼べば続きから揃える
 * - 新しいブランチを作る直前に、マージ済みの worktree を片づける（タスクは必ずここから始まるので取りこぼさない）
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { git, gitOk, listWorktrees, mainRootOf, say, toStderr, WorktreeError } from "./git.ts";
import { BASE_BRANCH, homeOf, issueNumberOf, KINDS, parseName } from "./layout.ts";

const log = (message: string) => say("wt:new", message);

export interface CreateDeps {
  readonly setup: (path: string) => void;
  /** マージ済みの片づけ（失敗しても作るのは止めない）。 */
  readonly prune: (main: string) => void;
  /** origin を取り直すか（テストは偽の origin を持たないので切る）。 */
  readonly fetch: boolean;
}

function add(main: string, args: readonly string[]): void {
  if (!toStderr(main, "git", ["worktree", "add", ...args]))
    throw new WorktreeError("git worktree add に失敗した（上の出力）");
}

/** 番号だけの名前で入り直す先（手元 → origin の順）。 */
function branchOfNumber(main: string, number: string): string {
  const find = (prefix: string, strip: number) =>
    git(main, [
      "for-each-ref",
      `--format=%(refname:lstrip=${strip})`,
      ...KINDS.map((kind) => `${prefix}/${kind}/${number}-*`),
    ])
      .split("\n")
      .filter((b) => b !== "");
  const found = find("refs/heads", 2);
  const branches = found.length > 0 ? found : find("refs/remotes/origin", 3);
  if (branches.length === 0) {
    throw new WorktreeError(
      `#${number} のブランチがまだ無い。新しく始めるなら '<種類>-${number}-<英小文字の slug>' の形で名前を付ける`,
    );
  }
  if (branches.length > 1)
    throw new WorktreeError(`#${number} のブランチが複数ある（${branches.join(" ")}）。どれかを名前に書く`);
  return branches[0] ?? "";
}

/** worktree を作って用意し、そのパスを返す。 */
export function createWorktree(name: string, cwd: string, deps: CreateDeps): string {
  const parsed = parseName(name);
  if (parsed.type === "invalid") throw new WorktreeError(`名前 '${name}' を使えない: ${parsed.reason}`);
  const main = mainRootOf(cwd);
  const home = homeOf(main);
  const path = join(home, parsed.dir);
  const worktrees = listWorktrees(main);

  // 同じ名前でもう作ってあれば、用意だけやり直す。
  if (worktrees.some((w) => w.path === path)) {
    log(`${path} はもうある。用意だけやり直す`);
    return finish(path, deps);
  }
  if (existsSync(path)) throw new WorktreeError(`${path} が worktree 以外で使われている。中を確かめて人が片づける`);
  mkdirSync(home, { recursive: true });

  if (parsed.type === "free") {
    if (gitOk(main, ["show-ref", "--verify", "--quiet", `refs/heads/${parsed.branch}`]))
      add(main, [path, parsed.branch]);
    else add(main, ["--no-track", "-b", parsed.branch, path, git(cwd, ["rev-parse", "HEAD"])]);
    return finish(path, deps);
  }

  const holder = worktrees.find((w) => w.branch !== undefined && issueNumberOf(w.branch) === parsed.number);
  if (holder) {
    throw new WorktreeError(
      `#${parsed.number} はもう ${holder.path}（${holder.branch ?? ""}）で作業中。同じ issue を2か所で持たない（続けるならそちらへ入る）`,
    );
  }
  if (deps.fetch && !toStderr(main, "git", ["fetch", "--quiet", "origin"])) {
    log("git fetch に失敗した（手元の origin/* のまま進める）");
  }

  const branch = parsed.type === "task" ? parsed.branch : branchOfNumber(main, parsed.number);
  if (gitOk(main, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])) {
    add(main, [path, branch]);
  } else if (gitOk(main, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${branch}`])) {
    add(main, ["--track", "-b", branch, path, `origin/${branch}`]);
  } else {
    const base = `origin/${BASE_BRANCH}`;
    if (!gitOk(main, ["show-ref", "--verify", "--quiet", `refs/remotes/${base}`]))
      throw new WorktreeError(`${base} が無い`);
    try {
      deps.prune(main);
    } catch (error) {
      log(`マージ済みの片づけに失敗した（作るのは続ける）: ${(error as Error).message}`);
    }
    log(`${branch} を ${base} から作る`);
    add(main, ["--no-track", "-b", branch, path, base]);
  }
  return finish(path, deps);
}

function finish(path: string, deps: CreateDeps): string {
  try {
    deps.setup(path);
  } catch (error) {
    throw new WorktreeError(
      `${path} は作ったが用意が途中で止まった（${(error as Error).message}）。` +
        `原因を直して \`pnpm wt:setup ${path}\` か、同じ名前でもう一度入る`,
    );
  }
  return path;
}
