/**
 * フックが「いまセッションがいる作業ツリー」を知るための部品。
 *
 * `$CLAUDE_PROJECT_DIR` はセッションを始めた場所のままで、worktree に入っても変わらない。
 * 入力 JSON の `cwd` は worktree に追随するので、そこから上へ `.git` を探す。
 * git を子プロセスで起こさないのは、Bash の呼び出しのたびに走るフックを軽く保つため。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface WorkTree {
  /** 作業ツリーの頂点。 */
  readonly root: string;
  /** 本体のクローン（`.git` がディレクトリ）なら true。linked worktree（`.git` がファイル）なら false。 */
  readonly isMainClone: boolean;
}

/** `dir` を含む作業ツリー。git の外なら `undefined`。 */
export function workTreeOf(dir: string): WorkTree | undefined {
  let current = resolve(dir);
  for (;;) {
    const dotGit = join(current, ".git");
    if (existsSync(dotGit)) return { root: current, isMainClone: statSync(dotGit).isDirectory() };
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/**
 * `dir` の作業ツリーでいま出しているブランチ名。detached・git の外・読めないときは `undefined`。
 * `.git` がファイル（linked worktree）なら、その `gitdir:` の先の HEAD を読む。
 */
export function currentBranch(dir: string): string | undefined {
  const tree = workTreeOf(dir);
  if (tree === undefined) return undefined;
  try {
    const dotGit = join(tree.root, ".git");
    const gitDir = tree.isMainClone
      ? dotGit
      : resolve(tree.root, /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim() ?? "");
    const head = readFileSync(join(gitDir, "HEAD"), "utf8");
    return /^ref:\s*refs\/heads\/(.+)$/m.exec(head)?.[1]?.trim();
  } catch {
    return undefined;
  }
}
