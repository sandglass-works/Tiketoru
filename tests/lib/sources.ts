/**
 * 走査テスト（ソースを読んで規約違反を落とすテスト）の土台。ファイルの集め方を1箇所で決める。
 *
 * 走査が壊れて0件になると検査は黙って緑になるので、1件も拾えなければ例外にする。
 * テスト専用。アプリのコードから import しない。
 */
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CHILD_TIMEOUT_MS, childEnv } from "./child-env.ts";

/** リポジトリの頂点（末尾 `/` 付き）。このファイルを `tests/lib/` に置く前提の `../../`。 */
export const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/**
 * コミットされうるテキストファイル全部を「パス＋中身」で返す。
 *
 * 追跡しているものに加え、まだ `git add` していない新しいファイルも拾う（gitignore 済みは除く）。
 * バイナリ（NUL を含むもの）と読めないものは落とす。リンクは Git と同じく参照文字列だけを読む。
 */
export function trackedTextFiles(options?: { root?: string }): { rel: string; text: string }[] {
  const root = realpathSync(options?.root ?? REPO_ROOT);
  const listed = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: root,
    encoding: "utf8",
    env: childEnv(),
    timeout: CHILD_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter((rel) => rel !== "");
  const out: { rel: string; text: string }[] = [];
  for (const rel of [...new Set(listed)]) {
    let text: string;
    try {
      const path = join(root, rel);
      if (realpathSync(dirname(path)) !== dirname(path)) continue;
      const stat = lstatSync(path);
      if (!stat.isSymbolicLink() && !stat.isFile()) continue;
      text = stat.isSymbolicLink() ? readlinkSync(path) : readFileSync(path, "utf8");
    } catch {
      continue;
    }
    if (!text.includes("\0")) out.push({ rel, text });
  }
  if (out.length === 0)
    throw new Error("コミットされうるテキストが1件も見つからない（走査テストが素通りしていないか確かめる）");
  return out;
}
