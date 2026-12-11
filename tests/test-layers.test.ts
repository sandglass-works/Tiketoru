/**
 * テストの層（vitest.config.ts）の決まりを固定する。どのテストファイルも拡張子でちょうど1つの層に入り、組まれずに
 * 黙って飛ばされるファイルが無いこと。層の include が消えたり拡張子が変わったりすると、そのテストは0件のまま緑になる。
 */
import { matchesGlob } from "node:path";
import { describe, expect, it } from "vitest";
import config, { EXCLUDE, LAYERS, RESERVED_LAYERS } from "../vitest.config.ts";
import { trackedTextFiles } from "./lib/sources.ts";

type LayerName = keyof typeof LAYERS;

/** 他の層の拡張子にも当たる広い層（node の `*.test.ts`）は、より狭い層に譲る。 */
function layerOf(rel: string): LayerName | "reserved" | null {
  if (EXCLUDE.some((g) => matchesGlob(rel, g))) return null;
  if (Object.values(RESERVED_LAYERS).some((r) => matchesGlob(rel, r.include))) return "reserved";
  const hits = (Object.keys(LAYERS) as LayerName[]).filter((name) => matchesGlob(rel, LAYERS[name]));
  return hits.find((name) => name !== "node") ?? hits[0] ?? null;
}

/** テストらしい名前なのに、どの層にも入らない・まだ組んでいない層に入るファイル。 */
export function strayTests(rels: readonly string[]): string[] {
  return rels.flatMap((rel) => {
    if (!/\.(test|spec)\.[cm]?[jt]sx?$/.test(rel)) return [];
    const layer = layerOf(rel);
    if (layer === "reserved") {
      const when = Object.values(RESERVED_LAYERS).find((r) => matchesGlob(rel, r.include))?.when ?? "";
      return [`${rel}（まだ組んでいない層。${when}で vitest.config.ts に組む）`];
    }
    return layer === null ? [`${rel}（どの層の拡張子にも当たらない）`] : [];
  });
}

describe("テストの層", () => {
  const rels = trackedTextFiles().map((f) => f.rel);

  it("走査が空振りしていない", () => {
    expect(rels.length).toBeGreaterThan(80);
    expect(strayTests(["a.test.ts", "b.workers.test.ts", "c.shell.test.ts", "src/x.ts"])).toEqual([]);
    expect(strayTests(["a.spec.ts", "b.test.js"])).toEqual([
      "a.spec.ts（どの層の拡張子にも当たらない）",
      "b.test.js（どの層の拡張子にも当たらない）",
    ]);
    expect(strayTests(["src/web/App.test.tsx"])[0]).toContain("まだ組んでいない層");
    expect(strayTests(["src/db/x.db.test.ts"])[0]).toContain("まだ組んでいない層");
    expect(layerOf("src/worker/index.workers.test.ts")).toBe("workers");
    expect(layerOf("tests/x.shell.test.ts")).toBe("shell");
    expect(layerOf("scratch/x.test.ts")).toBeNull();
  });

  it("どのテストファイルも組まれた層に入る", () => {
    expect(strayTests(rels), "拡張子を層の決まり（vitest.config.ts の冒頭）に合わせる").toEqual([]);
  });

  it("組んだ層はどれも1件以上のテストを持つ（include が壊れて0件のまま緑にならない）", () => {
    const counts = Object.fromEntries(
      (Object.keys(LAYERS) as LayerName[]).map((n) => [n, rels.filter((r) => layerOf(r) === n).length]),
    );
    expect(Object.entries(counts).filter(([, n]) => n === 0)).toEqual([]);
  });

  it("vitest の projects が LAYERS の拡張子をそのまま使い、狭い層を node から外している", () => {
    const projects = (config.test?.projects ?? []) as {
      test?: { name?: string; include?: string[]; exclude?: string[] };
    }[];
    const byName = new Map(projects.map((p) => [p.test?.name, p.test]));
    expect(byName.get("node")?.include).toEqual([LAYERS.node]);
    expect(byName.get("node")?.exclude).toEqual(
      expect.arrayContaining([LAYERS.workers, LAYERS.shell, RESERVED_LAYERS.db.include]),
    );
    expect(byName.get("workers")?.include).toEqual([LAYERS.workers]);
    // shell は VITEST_SHELL=1 のときだけ組む（pnpm test には入らない）。
    expect(byName.has("shell")).toBe(Boolean(process.env["VITEST_SHELL"]));
  });
});
