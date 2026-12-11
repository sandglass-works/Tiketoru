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
import ts from "typescript";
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

export interface SourceQuery {
  /** 起点（頂点からの相対パス）。ファイルを名指ししてもよい。 */
  readonly roots: readonly string[];
  /** 拡張子（`.` なし）。省略すると全部。 */
  readonly ext?: readonly string[];
  /** `*.test.ts(x)` を含めるか。既定は含めない（規約はアプリ・道具の本体に対して見る）。 */
  readonly includeTests?: boolean;
}

/**
 * 起点の下のコミットされうるファイル（相対パス）を返す。集め方は `trackedTextFiles` と同じ（gitignore 済みは入らない）。
 * テストが自前で readdirSync を書かずにここを通すことは tests/lib/sources.test.ts が見る。0件なら例外。
 */
export function sourceFiles(query: SourceQuery): string[] {
  return sourceTexts(query).map((f) => f.rel);
}

/** `sourceFiles` の中身つき。 */
export function sourceTexts(query: SourceQuery): { rel: string; text: string }[] {
  const roots = query.roots.map((r) => r.replace(/\/+$/, ""));
  const exts = query.ext?.map((e) => `.${e}`);
  const out = trackedTextFiles().filter(
    ({ rel }) =>
      roots.some((r) => rel === r || rel.startsWith(`${r}/`)) &&
      (exts === undefined || exts.some((e) => rel.endsWith(e))) &&
      (query.includeTests === true || !/\.test\.tsx?$/.test(rel)),
  );
  if (out.length === 0) {
    throw new Error(`走査対象が1件も無い: ${JSON.stringify(query)}（起点・拡張子を確かめる。黙って0件で通さない）`);
  }
  return out.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

/**
 * コメントを空白に置き換える。行数と各字句の位置は保つ（報告する行番号がずれない）。
 *
 * 自前の字句解析で書かない。正規表現リテラルの中の `"` や JSX の `</div>` を読み違えると、そこから後ろのコメントが
 * 丸ごと素通りする。TS の構文解析で字句（葉の節）を並べ、字句と字句のすき間（空白とコメント）だけを潰す。
 * JSX の地の文は字句として残す（中の `//` はコメントではない）。
 */
export function stripComments(text: string, fileName = "source.tsx"): string {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const keep: [number, number][] = [];
  const visit = (node: ts.Node): void => {
    const children = node.getChildren(source);
    if (children.length === 0) {
      const start = node.kind === ts.SyntaxKind.JsxText ? node.pos : node.getStart(source);
      if (node.end > start) keep.push([start, node.end]);
      return;
    }
    for (const child of children) visit(child);
  };
  visit(source);
  let result = "";
  let cursor = 0;
  for (const [start, end] of keep) {
    result += gap(text.slice(cursor, start)) + text.slice(start, end);
    cursor = end;
  }
  return result + gap(text.slice(cursor));
}

/** すき間（空白とコメント）を、改行だけ残して空白にする。 */
function gap(s: string): string {
  return s.replace(/[^\r\n]/g, " ");
}
