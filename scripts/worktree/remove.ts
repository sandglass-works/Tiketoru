/**
 * worktree を**片づける**（WorktreeRemove フック・`pnpm wt:rm <パス|名前>`・prune.ts から）と、
 * その作業場所の dev サーバーだけを止める（`pnpm dev:stop`）。
 *
 * 1本消す順番:
 *   1. その worktree の dev サーバーを止める（`.dev-port` で listen していて、cwd がその中のものだけ。ポートは持ち主の証明にならない）
 *   2. まだ中で動いているプロセスがあれば、何も消さずに理由と PID を出す（動いている側はファイルを見失って黙って止まる）
 *   3. その作業場所の Compose を片づけてから `git worktree remove`。**`--force` は付けない**（途中で変更されたら Git が断る）
 *   4. ブランチは消さない（push 済みの作業や PR の元なので。マージ済みのブランチは prune.ts が消す）
 *
 * 判定は**渡されたパスのリポジトリ**で行う（スクリプトの置き場ではなく）。置き場で決めると、worktree の中から
 * 「メインのつもりで自分の頂点」を渡したとき、登録済みの worktree として自分を消す。
 */
import { reapBrowsers, closeWorktreeMcp } from "../browser/processes.ts";
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  busyPids,
  cwdOf,
  dirtyFiles,
  git,
  listeners,
  listWorktrees,
  mainRootOf,
  real,
  say,
  topOf,
  WorktreeError,
} from "./git.ts";
import { downWorktree } from "./docker.ts";
import { homeOf, MAIN_DEV_PORT, owns, readDevPort } from "./layout.ts";

const log = (message: string) => say("wt:rm", message);

/** dev サーバー（その作業場所のポートで listen し、cwd がその作業場所のもの）を止める。止めた PID を返す。 */
export function stopDevServer(root: string): number[] {
  const main = mainRootOf(root);
  const port = readDevPort(root) ?? (root === main ? MAIN_DEV_PORT : undefined);
  if (port === undefined) return [];
  const stopped: number[] = [];
  for (const pid of listeners(port)) {
    const cwd = cwdOf(pid);
    if (cwd === undefined || !owns(root, main, cwd)) continue;
    try {
      process.kill(pid, "SIGTERM");
      stopped.push(pid);
    } catch {
      // もう終わっていた。
    }
  }
  return stopped;
}

/** 止めたプロセスが終わるのを少し待つ（終わる前に使用中の判定をすると、止めた相手を理由に残してしまう）。 */
function waitGone(pids: readonly number[], ms = 5000): void {
  const until = Date.now() + ms;
  const alive = () =>
    pids.some((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
  while (alive() && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
}

/** 片づける worktree のパス（名前なら登録から探す）。 */
function resolveTarget(target: string, cwd: string): string {
  if (isAbsolute(target) || target.startsWith(".") || existsSync(resolve(cwd, target))) {
    return real(resolve(cwd, target)).replace(/\/$/, "");
  }
  const main = mainRootOf(cwd);
  const found = listWorktrees(main).find((w) => w.path !== main && w.path.endsWith(`/${target}`));
  return found?.path ?? `${homeOf(main)}/${target}`;
}

/** 消せない理由（中で動いているプロセス・未コミットの変更や追跡外のファイル）。消せるなら `undefined`。 */
export function keepReason(path: string, busy: (path: string) => number[] = busyPids): string | undefined {
  const pids = busy(path);
  if (pids.length > 0) return `中でまだプロセスが動いている（PID: ${pids.join(" ")}）。終わってからやり直す`;
  const dirty = dirtyFiles(path);
  if (dirty.length > 0) {
    const shown = dirty.slice(0, 3).join(" ");
    return `未コミットの変更か追跡外のファイルがある（${shown}${dirty.length > 3 ? " …" : ""}）。要らないと確かめたら人が消す`;
  }
  return undefined;
}

/** 1本消す。消したら true、残したら理由を出して false。 */
export function removeWorktree(target: string, cwd: string): boolean {
  const path = resolveTarget(target, cwd);
  if (!existsSync(path)) {
    log(`${path} が無い（\`git worktree list\` で確かめる）`);
    return false;
  }
  let main: string;
  try {
    main = mainRootOf(path);
  } catch {
    throw new WorktreeError(`${path} は git の作業ツリーではない`);
  }
  if (main !== mainRootOf(cwd)) throw new WorktreeError(`${path} は別のリポジトリの作業場所`);
  const entry = listWorktrees(main).find((w) => w.path === path);
  if (!entry) {
    throw new WorktreeError(`${path} は worktree として登録されていない（\`git worktree list\` で確かめる）`);
  }
  if (path === main || topOf(path) !== path)
    throw new WorktreeError(`${path} はメインの作業場所か worktree の頂点ではない`);

  if (entry.locked) throw new WorktreeError(`${path} はロックされている`);
  closeWorktreeMcp(path);
  reapBrowsers(path, false);
  const stopped = stopDevServer(path);
  if (stopped.length > 0) {
    log(`dev サーバーを止めた（PID: ${stopped.join(" ")}）`);
    waitGone(stopped);
  }
  const reason = keepReason(path);
  if (reason !== undefined) {
    log(`${path} を残した: ${reason}`);
    return false;
  }
  downWorktree(main, path);
  try {
    git(main, ["worktree", "remove", path]);
  } catch (error) {
    log(`${path} を残した: git worktree remove が断った（${String((error as Error).message).trim()}）`);
    return false;
  }
  log(`${path} を消した（ブランチは残してある）`);
  return true;
}
