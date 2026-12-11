/**
 * 走査テストの土台（tests/lib/sources.ts）が黙って壊れないことと、各テストがファイルの集め方を書き写さないことを見る。
 * 集め方が何通りもあると、どれか1つが0件のまま緑になっても気付けない。
 */
import { describe, expect, it } from "vitest";
import { REPO_ROOT, sourceFiles, sourceTexts, stripComments } from "./sources.ts";

/** 自分自身（禁じた形を検知の条件として書いている）。 */
const SELF = "tests/lib/sources.test.ts";

/** ファイルの集め方を自前で書いてよいファイルと、その理由。 */
const ALLOWED_OWN_WALK: Readonly<Record<string, string>> = {
  "tests/lib/sources.ts": "集め方そのものの実体",
  ".claude/hooks/lib/rules.ts": "テストではなくフックの本体。触ったパスに当たる規約を読む",
  "scripts/worktree/setup.ts": "テストではなく worktree の用意。メインの頂点の秘密のファイルを写す",
};

/** ファイルの集め方を自前で書いている箇所を `相対パス:行（理由）` で返す。コメントの中の言及は数えない。 */
export function ownWalks(files: readonly { rel: string; text: string }[]): string[] {
  const WALK = /\b(readdirSync|readdir|opendirSync|opendir|globSync|glob)\s*\(/g;
  return files.flatMap(({ rel, text }) => {
    if (rel === SELF || rel in ALLOWED_OWN_WALK) return [];
    const code = stripComments(text, rel);
    return [...code.matchAll(WALK)].map((m) => `${rel}:${code.slice(0, m.index).split("\n").length}（${m[1]}）`);
  });
}

describe("走査の土台", () => {
  it("起点の下のファイルを拾い、テストは既定で外す", () => {
    const files = sourceFiles({ roots: ["tests/lib"] });
    expect(files).toContain("tests/lib/sources.ts");
    expect(files).not.toContain(SELF);
    expect(sourceFiles({ roots: ["tests/lib"], includeTests: true })).toContain(SELF);
    expect(sourceFiles({ roots: ["docs"], ext: ["md"] }).every((f) => f.endsWith(".md"))).toBe(true);
  });

  it("起点から1件も拾えなければ例外にする（0件のまま緑にしない）", () => {
    expect(() => sourceFiles({ roots: ["no-such-dir"] })).toThrow(/走査対象が1件も無い/);
    expect(() => sourceFiles({ roots: ["tests/lib"], ext: ["tsx"] })).toThrow(/走査対象が1件も無い/);
  });

  it("頂点からの相対パスで返す（テストの実行位置に依らない）", () => {
    expect(REPO_ROOT.endsWith("/")).toBe(true);
    expect(sourceTexts({ roots: ["package.json"] })[0]?.text).toContain('"name"');
  });

  it("stripComments はコメントだけを潰し、行と位置と文字列を保つ", () => {
    const src = ['const url = "https://example.org"; // 説明', "/* 済み\n 済み */", "const a = 1;"].join("\n");
    const out = stripComments(src);
    expect(out).toContain('"https://example.org"');
    expect(out).not.toMatch(/説明|済み/);
    expect(out.length).toBe(src.length);
    expect(out.split("\n").length).toBe(src.split("\n").length);
  });

  it("stripComments は正規表現リテラルの引用符・除算・JSX の地の文・テンプレートに釣られない", () => {
    const regex = ["const q = /\\?[^\\s\"'<>]+/g;", "/* 済み */", "const a = 1;"].join("\n");
    expect(stripComments(regex)).not.toContain("済み");
    expect(stripComments(regex)).toContain("/\\?[^\\s\"'<>]+/g");
    const jsx = ["const w = a / b;", "const x = <p>// 地の文</p>;", "</div>;", "/* 済み */"].join("\n");
    expect(stripComments(jsx)).toContain("// 地の文");
    expect(stripComments(jsx)).not.toContain("済み");
    expect(stripComments("const t = `a ${b /* 済み */} //c`;")).toBe("const t = `a ${b         } //c`;");
  });
});

describe("走査テストの書き方", () => {
  const files = sourceTexts({
    roots: ["tests", "scripts", ".claude/hooks", "src"],
    ext: ["ts", "tsx"],
    includeTests: true,
  });

  it("走査が空振りしていない", () => {
    expect(files.length).toBeGreaterThan(40);
    expect(ownWalks([{ rel: "tests/x.test.ts", text: 'readdirSync("docs");\nconst f = globSync("**");' }])).toEqual([
      "tests/x.test.ts:1（readdirSync）",
      "tests/x.test.ts:2（globSync）",
    ]);
    expect(
      ownWalks([{ rel: "tests/x.test.ts", text: "// readdirSync() は使わない\nconst a = sourceFiles({ roots });" }]),
    ).toEqual([]);
  });

  it("ファイルの集め方は tests/lib/sources.ts を通す", () => {
    expect(
      ownWalks(files),
      "sourceFiles / sourceTexts / trackedTextFiles（tests/lib/sources.ts）で集める。ソースを読むためでないものは ALLOWED_OWN_WALK へ理由つきで足す",
    ).toEqual([]);
  });

  it("ALLOWED_OWN_WALK に書いたファイルが在る（消えた例外を残さない）", () => {
    const known = new Set(files.map((f) => f.rel));
    expect(Object.keys(ALLOWED_OWN_WALK).filter((rel) => !known.has(rel))).toEqual([]);
  });
});
