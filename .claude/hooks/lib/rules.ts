/**
 * `.claude/rules/*.md` を、Write と Bash で触ったときにも載せる。
 *
 * なぜ要るか: パスで載せる規約は Read したときにしか載らない。何も読まずに Write した新しいファイルや、
 * `cat > … <<'EOF'`・`sed -i` で書いたファイルには規約が1文字も載らないまま書かれる。
 *
 * 対応表は持たない。判定に使うのはルールファイル自身の `paths:` で、ルールを足せばここは何もしなくても追随する。
 * Bash ではコマンドに出るパスらしい語を全部当てる（書き込み先だけを正しく取り出すのは原理的に無理で、
 * 外したときの損は1回の注入で済む）。Bash の側は同じルールをセッションで1回だけ載せる。
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, matchesGlob, relative } from "node:path";

export interface Rule {
  readonly name: string;
  readonly paths: readonly string[];
  /** 載せる本文（frontmatter と HTML コメントを除いたもの）。 */
  readonly body: string;
}

export function loadRules(root: string): Rule[] {
  const dir = join(root, ".claude", "rules");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => parseRule(f.replace(/\.md$/, ""), readFileSync(join(dir, f), "utf8")));
}

export function parseRule(name: string, text: string): Rule {
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  const paths: string[] = [];
  let inPaths = false;
  for (const line of (fm?.[1] ?? "").split("\n")) {
    if (/^paths:\s*$/.test(line)) {
      inPaths = true;
      continue;
    }
    const item = /^\s*-\s*["']?([^"']+)["']?\s*$/.exec(line);
    if (inPaths && item?.[1]) paths.push(item[1]);
    else if (/^\S/.test(line)) inPaths = false;
  }
  const body = (fm ? text.slice(fm[0].length) : text).replace(/<!--[\s\S]*?-->\n?/g, "").trim();
  return { name, paths, body };
}

/** 作業ツリーの頂点からの相対パス。頂点の外なら `undefined`。 */
export function relativeToRoot(root: string, path: string): string | undefined {
  const rel = isAbsolute(path) ? relative(root, path) : path.replace(/^\.\//, "");
  return rel === "" || rel.startsWith("..") || isAbsolute(rel) ? undefined : rel;
}

export function rulesFor(rules: readonly Rule[], relPaths: readonly string[]): Rule[] {
  return rules.filter((r) => r.paths.some((glob) => relPaths.some((p) => matchesGlob(p, glob))));
}

/** パスらしい語（`/` か拡張子を含み、空白・式を含まない）。 */
export function looksLikePath(word: string): boolean {
  return /^[\w.@~/-][\w.@/+-]*$/.test(word) && (word.includes("/") || /\.\w+$/.test(word));
}

/** このセッションで初めて載せるルールだけを返し、載せた印を付ける。session_id が使えなければ毎回載せる。 */
export function firstTimeInSession(rules: readonly Rule[], sessionId: string | undefined): Rule[] {
  if (sessionId === undefined || !/^[A-Za-z0-9_-]+$/.test(sessionId)) return [...rules];
  return rules.filter((r) => {
    const mark = join(tmpdir(), `claude-rule-${sessionId}-${r.name}`);
    if (existsSync(mark)) return false;
    try {
      writeFileSync(mark, "");
    } catch {
      // 印が書けなくても載せる（載らないより重複する方がまし）。
    }
    return true;
  });
}

export function formatRules(rules: readonly Rule[]): string {
  return rules
    .map((r) => `# 規約 .claude/rules/${r.name}.md（触ったパスに当たったので載せた）\n\n${r.body}`)
    .join("\n\n");
}
