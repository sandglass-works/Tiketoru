/**
 * worktree のスクリプトが叩く git とプロセスの問い合わせ（lsof）。判定は layout.ts、ここは読むだけの部品。
 *
 * **stdout に何も出さない。** WorktreeCreate フックは stdout を worktree のパスとして読むので、git や install の
 * 出力は stderr へ流す（`toStderr`）。同期の呼び出しには必ず打ち切りを付ける（返らないと作るのも消すのも止まる）。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname } from "node:path";

const TIMEOUT_MS = 60_000;

/** スクリプトの失敗。メッセージをそのまま人に見せ、0 以外で終わる。 */
export class WorktreeError extends Error {
  override name = "WorktreeError";
}

export const say = (prefix: string, message: string) => console.error(`${prefix}: ${message}`);

/** git を流して stdout を返す（末尾の改行は落とす。行頭の空白は意味を持つので残す）。失敗したら投げる。 */
export function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: TIMEOUT_MS,
  }).trimEnd();
}

/** git を流して成否だけを返す。 */
export function gitOk(cwd: string, args: readonly string[]): boolean {
  const r = spawnSync("git", ["-C", cwd, ...args], { stdio: "ignore", timeout: TIMEOUT_MS });
  return r.status === 0;
}

/** コマンドの出力を全部 stderr へ流して成否を返す（`git worktree add`・`pnpm install`）。 */
export function toStderr(cwd: string, command: string, args: readonly string[], timeout = TIMEOUT_MS): boolean {
  const r = spawnSync(command, args, { cwd, stdio: ["ignore", 2, 2], timeout });
  return r.status === 0;
}

/** パスを実パスにする（macOS の /var → /private/var。git worktree list は実パスで返す）。 */
export function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** メインの作業場所（`.git` を持つ方）。worktree の中からでも辿れる。git の外なら投げる。 */
export function mainRootOf(dir: string): string {
  return real(dirname(git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])));
}

/** git の共通ディレクトリ（全部の worktree で共有する `.git`）。 */
export function commonDirOf(dir: string): string {
  return git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
}

/** 作業ツリーの頂点。 */
export function topOf(dir: string): string {
  return real(git(dir, ["rev-parse", "--show-toplevel"]));
}

/** それが（メインではなく）追加の worktree か。 */
export function isLinked(dir: string): boolean {
  const gitDir = git(dir, ["rev-parse", "--path-format=absolute", "--git-dir"]);
  return gitDir !== git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
}

export interface WorktreeEntry {
  readonly path: string;
  readonly head: string;
  readonly locked: boolean;
  /** 出しているブランチ（`refs/heads/` を外した名前）。detached なら `undefined`。 */
  readonly branch: string | undefined;
}

/** 登録済みの worktree（先頭がメイン）。置き場ではなく登録から探す（置き場の外に作ったものも辿れる）。 */
export function listWorktrees(main: string): WorktreeEntry[] {
  const out: WorktreeEntry[] = [];
  for (const block of git(main, ["worktree", "list", "--porcelain"]).split(/\n\n+/)) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    if (path === undefined) continue;
    out.push({
      path,
      locked: /^locked(?: |$)/m.test(block),
      head: /^HEAD (\w+)$/m.exec(block)?.[1] ?? "",
      branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1],
    });
  }
  return out;
}

/** ブランチの先頭の SHA。無ければ `undefined`。 */
export function revOf(main: string, ref: string): string | undefined {
  try {
    return git(main, ["rev-parse", "--verify", "--quiet", ref]);
  } catch {
    return undefined;
  }
}

/** 未コミットの変更と追跡外のファイル（`git status --porcelain` のパス。無視したファイルは含まない）。 */
export function dirtyFiles(dir: string): string[] {
  return git(dir, ["status", "--porcelain"])
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.slice(3));
}

function lsof(args: readonly string[]): string {
  // 見られないプロセスがあると 1 で終わるが、見えた分は出すので終了コードは見ない。
  return spawnSync("lsof", ["-nP", ...args], { encoding: "utf8", timeout: TIMEOUT_MS }).stdout ?? "";
}

/** cwd がその中にあるプロセス（自分は除く）。テストの実行中・push の品質ゲート・dev サーバー・開いたままのシェル。 */
export function busyPids(path: string): number[] {
  const pids = new Set<number>();
  let pid = 0;
  for (const line of lsof(["-d", "cwd", "-Fpn"]).split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n")) {
      const cwd = line.slice(1);
      if ((cwd === path || cwd.startsWith(`${path}/`)) && pid !== process.pid) pids.add(pid);
    }
  }
  return [...pids].sort((a, b) => a - b);
}

/** そのポートで listen しているプロセス。 */
export function listeners(port: number): number[] {
  return lsof([`-iTCP:${port}`, "-sTCP:LISTEN", "-t"])
    .split("\n")
    .filter((s) => s !== "")
    .map(Number);
}

/** プロセスの cwd。見えなければ `undefined`。 */
export function cwdOf(pid: number): string | undefined {
  const line = lsof(["-a", "-p", String(pid), "-d", "cwd", "-Fn"])
    .split("\n")
    .find((l) => l.startsWith("n"));
  return line?.slice(1);
}
