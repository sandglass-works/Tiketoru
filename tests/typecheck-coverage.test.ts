/**
 * コミットされうる TypeScript が1つ残らず `pnpm typecheck` のどれかの tsconfig に入っていること。
 *
 * 型検査から漏れる方向の壊れ方は何も鳴らない。include を書き換えたとき、新しい置き場を作ったとき、同じ場所に
 * 拡張子だけ違う同名のファイル（`x.test.ts` と `x.test.tsx`）を置いたとき（tsc はワイルドカードで拾った片方を黙って捨てる）に起きる。
 * 対象の一覧は tsc 自身の解決（tests/lib/ts-project.ts）に聞く。
 */
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sourceTexts, trackedTextFiles } from "./lib/sources.ts";
import { isRepoSource, parseTsconfig, relFromRepo, TSCONFIGS } from "./lib/ts-project.ts";

const TS_SOURCE = /\.(ts|tsx|mts|cts)$/;

/** 型検査から漏れたソースを並べる。 */
export function uncovered(sources: readonly string[], targets: ReadonlySet<string>): string[] {
  return sources.filter((rel) => !targets.has(rel)).map((rel) => `${rel}（どの tsconfig にも入っていない）`);
}

/** 拡張子だけが違う同名のソース。 */
export function stemCollisions(sources: readonly string[]): string[] {
  const byStem = new Map<string, string[]>();
  for (const rel of sources) {
    const stem = rel.replace(TS_SOURCE, "");
    byStem.set(stem, [...(byStem.get(stem) ?? []), rel]);
  }
  return [...byStem.values()].filter((group) => group.length > 1).map((group) => group.join(" と "));
}

describe("型検査の対象から漏れるソースが無い", () => {
  const sources = trackedTextFiles()
    .map((f) => f.rel)
    .filter((rel) => TS_SOURCE.test(rel) && !rel.endsWith(".d.ts"));
  const targets = new Set(
    TSCONFIGS.flatMap((name) =>
      parseTsconfig(name)
        .fileNames.filter(isRepoSource)
        .map((f) => relFromRepo(path.resolve(f))),
    ),
  );

  it("走査が空振りしていない", () => {
    expect(sources.length).toBeGreaterThan(40);
    expect(targets.size).toBeGreaterThan(40);
    expect(uncovered(["a.ts", "b.ts"], new Set(["a.ts"]))).toEqual(["b.ts（どの tsconfig にも入っていない）"]);
    expect(stemCollisions(["x.test.ts", "x.test.tsx", "y.ts"])).toEqual(["x.test.ts と x.test.tsx"]);
    expect(stemCollisions(["x.ts", "x.test.ts"])).toEqual([]);
  });

  it("どのソースもいずれかの tsconfig の対象に入っている", () => {
    expect(
      uncovered(sources, targets),
      "型エラーがあっても pnpm typecheck が緑になる。置き場に合う tsconfig の include に足す（tests/lib/ts-project.ts の TSCONFIGS）",
    ).toEqual([]);
  });

  it("拡張子だけが違う同名のソースを置かない", () => {
    expect(stemCollisions(sources), "tsc は片方しか型検査しない。名前を分ける").toEqual([]);
  });

  it("pnpm typecheck が TSCONFIGS を全部回す", () => {
    const pkg = JSON.parse(sourceTexts({ roots: ["package.json"] })[0]?.text ?? "{}") as {
      scripts?: Record<string, string>;
    };
    const script = pkg.scripts?.["typecheck"] ?? "";
    const run = [...script.matchAll(/\btsc\w*\s+-p\s+(\S+)/g)].map((m) => m[1]);
    expect(run.sort()).toEqual([...TSCONFIGS].sort());
  });
});
