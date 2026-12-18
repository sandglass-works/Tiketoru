/**
 * マージ済みの PR の worktree とローカルのブランチを**片づける**（`pnpm wt:prune [--dry-run]`）。
 *
 * git にも GitHub にも「PR がマージされたら手元の worktree を消す」機能は無いので、必ず通る操作に相乗りさせる:
 * 新しいブランチを作る直前（create.ts）と、メインの作業場所での pull の後（.husky/post-merge と、rebase の pull の .husky/post-rewrite・裏で）。
 * 定期実行にはしない（手元のマシンは寝ている時間が長く、動けば他の作業の最中に消しに来る）。
 *
 * 消すのは次を**全部**満たすブランチだけ（1つでも外れたら残し、理由を出す）:
 *   1. そのブランチを head にした PR が MERGED（squash merge なので `git branch --merged` では判定できない）
 *   2. ローカルのブランチの先頭が、その PR の head と同じ（マージ後に足したコミットがあれば残す）
 *   3. origin にブランチが残っているなら、その先頭も同じ
 *   4・5. worktree があるなら、中で動いているプロセスも、未コミットの変更・追跡外のファイルも無い（remove.ts の keepReason）
 * ブランチの無い（detached HEAD の）worktree は、HEAD が origin/main に取り込み済みなら 4・5 で同じように消す。
 * 守るのは `main` とメインの作業場所で開いているブランチだけ。GitHub に問い合わせられなければブランチは何も消さない。
 * dry-run も同じ判定にする（判定を省くと「消す予定」と出して実際は消えない）。消したブランチは戻し方（SHA）を出す。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pruneDocker } from "./docker.ts";
import { commonDirOf, git, gitOk, listWorktrees, revOf, say, toStderr, WorktreeError } from "./git.ts";
import { BASE_BRANCH } from "./layout.ts";
import { keepReason, removeWorktree } from "./remove.ts";

const log = (message: string) => say("wt:prune", message);
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export interface PruneOptions {
  readonly main: string;
  readonly dryRun: boolean;
  readonly fetch: boolean;
  /** gh のコマンド（テストは PR の一覧を返すだけの偽物を渡す）。 */
  readonly gh: string;
}

interface MergedPr {
  readonly branch: string;
  readonly oid: string;
  readonly number: number;
}

/** マージ済みの PR を、ブランチごとに gh を呼ばず GraphQL の別名で50本ずつ束ねて引く。 */
function queryMerged(main: string, gh: string, branches: readonly string[]): MergedPr[] {
  const out: MergedPr[] = [];
  for (let i = 0; i < branches.length; i += 50) {
    const chunk = branches.slice(i, i + 50);
    const decl = chunk.map((_, j) => `, $b${j}: String!`).join("");
    const body = chunk
      .map(
        (_, j) =>
          ` b${j}: pullRequests(headRefName: $b${j}, states: MERGED, first: 5) { nodes { number headRefName headRefOid } }`,
      )
      .join("");
    const query = `query($owner: String!, $name: String!${decl}) { repository(owner: $owner, name: $name) {${body} } }`;
    const args = ["api", "graphql", "-F", "owner={owner}", "-F", "name={repo}", "-f", `query=${query}`];
    chunk.forEach((b, j) => args.push("-f", `b${j}=${b}`));
    const json = JSON.parse(execFileSync(gh, args, { cwd: main, encoding: "utf8", timeout: 60_000 })) as {
      data?: { repository?: Record<string, { nodes?: { number: number; headRefName: string; headRefOid: string }[] }> };
    };
    const repo = json.data?.repository;
    if (repo === undefined) throw new WorktreeError("gh の応答に repository が無い");
    for (const conn of Object.values(repo)) {
      for (const n of conn.nodes ?? []) out.push({ branch: n.headRefName, oid: n.headRefOid, number: n.number });
    }
  }
  return out;
}

/** 片づけを1本ずつ通す（続けて pull すると、裏の片づけが2本同じ worktree を消しに行く）。 */
function withLock<T>(main: string, run: () => T): T {
  const lock = join(commonDirOf(main), "wt-prune.lock");
  for (let waited = 0; ; waited += 1) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      let owner = 0;
      try {
        owner = Number(readFileSync(join(lock, "owner"), "utf8"));
        process.kill(owner, 0);
      } catch {
        // 持ち主がいない（置き去り）か、作られた直後で owner がまだ無い。
        if (owner > 0 || waited > 5) rmSync(lock, { recursive: true, force: true });
      }
      if (waited > 600) throw new WorktreeError(`別の片づけ（PID ${owner}）が終わらない。${lock} を確かめる`);
      sleep(1000);
    }
  }
  try {
    writeFileSync(join(lock, "owner"), String(process.pid));
    return run();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

export function prune(options: PruneOptions): void {
  withLock(options.main, () => pruneLocked(options));
}

function pruneLocked({ main, dryRun, fetch, gh }: PruneOptions): void {
  let kept = 0;
  let removedWorktrees = 0;
  let removedBranches = 0;
  const keep = (what: string, why: string) => {
    log(`残す ${what}: ${why}`);
    kept += 1;
  };
  /** worktree を消せたら true（dry-run は「消す予定」と出して true）。 */
  const removeIdle = (path: string, what: string): boolean => {
    if (locked.has(path)) {
      keep(what, "worktree がロックされている");
      return false;
    }
    const reason = keepReason(path);
    if (reason !== undefined) {
      keep(what, `worktree ${path} の${reason}`);
      return false;
    }
    if (dryRun) {
      log(`消す予定: worktree ${path}`);
      return true;
    }
    if (!removeWorktree(path, main)) {
      keep(what, `worktree ${path} を消せなかった（理由は上の wt:rm）`);
      return false;
    }
    removedWorktrees += 1;
    return true;
  };

  if (fetch && !toStderr(main, "git", ["fetch", "--quiet", "--prune", "origin"])) {
    log("git fetch に失敗した（手元の origin/* のまま判定する）");
  }
  // ディレクトリを手で消した worktree の登録だけを落とす（残っているとブランチを消せない）。
  if (!dryRun) git(main, ["worktree", "prune"]);

  const registered = listWorktrees(main);
  const locked = new Set(registered.filter((w) => w.locked).map((w) => w.path));
  pruneDocker(main, dryRun, locked);
  // dry-run では登録だけが残りうる。既に無い場所で git status を実行しない。
  const worktrees = registered.filter((w) => w.path !== main && (w.locked || existsSync(w.path)));
  const base = `origin/${BASE_BRANCH}`;
  // detached HEAD の worktree（GitHub への問い合わせが要らないので先に流す）。
  for (const w of worktrees.filter((x) => x.branch === undefined)) {
    if (gitOk(main, ["merge-base", "--is-ancestor", w.head, base])) removeIdle(w.path, `${w.path}（detached）`);
    else keep(`${w.path}（detached）`, `HEAD（${w.head.slice(0, 12)}）が ${base} に無い`);
  }

  const protect = new Set([BASE_BRANCH, registered[0]?.branch ?? ""]);
  const candidates = git(main, ["for-each-ref", "--format=%(refname:short)", "refs/heads/"])
    .split("\n")
    .filter((b) => b !== "" && !protect.has(b));
  if (candidates.length === 0) return summary();

  let merged: MergedPr[];
  try {
    merged = queryMerged(main, gh, candidates);
  } catch (error) {
    log(
      `GitHub に PR の状態を問い合わせられない（\`gh auth status\` を確かめる）。ブランチは何も消さない: ${(error as Error).message}`,
    );
    return summary();
  }

  for (const branch of candidates) {
    const prs = merged.filter((p) => p.branch === branch);
    if (prs.length === 0) continue; // 作業中か PR の前。黙って残す。
    const sha = revOf(main, `refs/heads/${branch}`) ?? "";
    const pr = prs.find((p) => p.oid === sha);
    if (pr === undefined) {
      keep(branch, "マージ済みの PR の head より後にコミットがある");
      continue;
    }
    const remote = revOf(main, `refs/remotes/origin/${branch}`);
    if (remote !== undefined && remote !== sha) {
      keep(branch, `origin の ${branch} が PR の head と違う`);
      continue;
    }
    const wt = worktrees.find((w) => w.branch === branch);
    if (wt !== undefined && !removeIdle(wt.path, branch)) continue;
    if (dryRun) {
      log(`消す予定: ブランチ ${branch}（PR #${pr.number}・${sha}）`);
    } else if (gitOk(main, ["branch", "-D", branch])) {
      log(`ブランチ ${branch} を消した（PR #${pr.number}。戻すなら \`git branch ${branch} ${sha}\`）`);
      removedBranches += 1;
    } else {
      keep(branch, "git branch -D に失敗した");
    }
  }
  return summary();

  function summary(): void {
    if (dryRun) log(`dry-run: 何も消していない（Git で残す ${kept} 件）`);
    else if (removedWorktrees + removedBranches + kept > 0) {
      log(`worktree ${removedWorktrees} 件・ブランチ ${removedBranches} 件を片づけた（残す ${kept} 件）`);
    }
  }
}
