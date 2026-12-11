/**
 * worktree を**使える状態にする**（冪等）。create.ts の最後に流し、手で `pnpm wt:setup [<パス>]` でもやり直せる。
 *
 *   1. 依存を lockfile のとおりに入れる。husky の `prepare` がその worktree の `.husky/_` を作る
 *   2. git のフックがその worktree で動くことを確かめる（`.husky/_` が無いと push 前の品質ゲートが黙って飛ばされる）
 *   3. 手元の秘密のファイル（`.dev.vars*`・`.env*`）をメインから写す。既にあれば触らない。値は出さない
 *   4. dev サーバーの待受ポートを `.dev-port` に割り当てる（他の作業場所と重ねない。埋まっていれば失敗）
 *
 * 手元の D1 などの状態（`.cloudflare/state`）は作業場所の頂点の下に置かれるので、何もしなくても worktree ごとに分かれる。
 * 経過はすべて stderr へ（WorktreeCreate フックは stdout を worktree のパスとして読む）。
 */
import { constants, copyFileSync, existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isSecretName } from "../../.claude/hooks/checks/secret-files.ts";
import {
  git,
  gitOk,
  isLinked,
  listeners,
  listWorktrees,
  mainRootOf,
  say,
  toStderr,
  topOf,
  WorktreeError,
} from "./git.ts";
import { PORT_FILE, PORT_RANGE, pickPort, readDevPort } from "./layout.ts";

const log = (message: string) => say("wt:setup", message);

export interface SetupDeps {
  /** 依存を入れる。成否を返す。 */
  readonly install: (top: string) => boolean;
  /** そのポートでいま listen されているか。 */
  readonly isListening: (port: number) => boolean;
}

export const DEFAULT_SETUP_DEPS: SetupDeps = {
  install: (top) => {
    // テストは一時リポジトリで回すので、依存の入れ方を差し替える（`WT_INSTALL` にシェルのコマンドを渡す）。
    const stub = process.env["WT_INSTALL"];
    if (stub !== undefined) return toStderr(top, "sh", ["-c", stub]);
    log(`pnpm install --frozen-lockfile（${top}）`);
    // 遅いのは初回の取得だけ（ストアは共有なので、2本目からは数秒で終わる）。
    return toStderr(top, "pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], 600_000);
  },
  isListening: (port) => listeners(port).length > 0,
};

/** その worktree で git のフック（husky の `.husky/_/pre-push`）が動くか。動かないなら理由を返す。 */
export function hooksProblem(top: string): string | undefined {
  let hooksPath: string;
  try {
    hooksPath = git(top, ["config", "--get", "core.hooksPath"]);
  } catch {
    return "core.hooksPath が設定されていない（husky が入っていない）。メインで `pnpm install` を流す";
  }
  const prePush = join(top, hooksPath, "pre-push");
  if (!existsSync(prePush)) return `${prePush} が無い。git のフック（push 前の品質ゲート）が動かない`;
  return (statSync(prePush).mode & 0o111) === 0 ? `${prePush} に実行の権限が無い` : undefined;
}

/** メインの手元の秘密のファイルを写す。写したファイル名を返す（値は読まない・出さない）。 */
export function copySecrets(main: string, top: string): string[] {
  const copied: string[] = [];
  for (const name of readdirSync(main)) {
    if (!isSecretName(name) || !statSync(join(main, name)).isFile()) continue;
    if (existsSync(join(top, name))) continue;
    // COPYFILE_EXCL: 既にあれば写さない（worktree で書き換えたものを上書きしない）。
    copyFileSync(join(main, name), join(top, name), constants.COPYFILE_EXCL);
    copied.push(name);
  }
  return copied;
}

/** 待受ポートを割り当てる（既にあればそのまま）。割り当てたポートを返す。 */
export function assignPort(main: string, top: string, isListening: (port: number) => boolean): number {
  const current = readDevPort(top);
  if (current !== undefined) return current;
  const claimed = new Set(
    listWorktrees(main)
      .filter((w) => w.path !== top)
      .flatMap((w) => readDevPort(w.path) ?? []),
  );
  const port = pickPort(claimed, isListening);
  if (port === undefined) {
    throw new WorktreeError(
      `空いているポートが ${PORT_RANGE.first}〜${PORT_RANGE.last} に無い。使い終わった worktree を \`pnpm wt:rm <名前>\` で片づける`,
    );
  }
  writeFileSync(join(top, PORT_FILE), `${port}\n`);
  return port;
}

export function setupWorktree(dir: string, deps: SetupDeps = DEFAULT_SETUP_DEPS): void {
  const top = topOf(dir);
  if (!isLinked(top))
    throw new WorktreeError(`${top} はメインの作業場所（worktree ではない）。メインは \`pnpm install\` で用意する`);
  const main = mainRootOf(top);

  if (!deps.install(top)) throw new WorktreeError(`${top} で依存を入れられなかった。上の出力を見て直し、やり直す`);
  const problem = hooksProblem(top);
  if (problem !== undefined) throw new WorktreeError(problem);

  const copied = copySecrets(main, top);
  if (copied.length > 0) log(`メインから写した: ${copied.join("・")}（既にあったものは触っていない）`);

  const port = assignPort(main, top, deps.isListening);
  log(`できた: ${top}（dev サーバーは中で \`pnpm dev\`。http://localhost:${port}/）`);
  // ブランチが古くて .gitignore に .dev-port が無いと、追跡外として片づけを止める。早めに知らせる。
  if (!gitOk(top, ["check-ignore", "-q", PORT_FILE])) log(`${PORT_FILE} が gitignore されていない。main を取り込む`);
}
