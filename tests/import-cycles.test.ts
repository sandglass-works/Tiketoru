/**
 * import の循環が無いことを固定する。循環は実行時に値が undefined になって初めて気付く事故になる。
 * グラフを1回組んで強連結成分（Tarjan）を取る。型だけの import も数える（型の循環も分け方の崩れの印）。
 */
import { describe, expect, it } from "vitest";
import { relFromRepo, repoImports } from "./lib/ts-project.ts";

type Graph = Map<string, string[]>;

/** 循環している強連結成分（要素が2以上、または自分を import している1要素）。 */
export function findCycles(graph: Graph): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  let counter = 0;
  const visit = (node: string): void => {
    index.set(node, counter);
    low.set(node, counter);
    counter++;
    stack.push(node);
    onStack.add(node);
    for (const next of graph.get(node) ?? []) {
      if (!index.has(next)) {
        visit(next);
        low.set(node, Math.min(low.get(node) ?? 0, low.get(next) ?? 0));
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node) ?? 0, index.get(next) ?? 0));
      }
    }
    if (low.get(node) === index.get(node)) {
      const component: string[] = [];
      let popped: string | undefined;
      do {
        popped = stack.pop();
        if (popped === undefined) break;
        onStack.delete(popped);
        component.push(popped);
      } while (popped !== node);
      if (component.length > 1 || (graph.get(node) ?? []).includes(node)) cycles.push(component);
    }
  };
  for (const node of graph.keys()) if (!index.has(node)) visit(node);
  return cycles;
}

describe("import の循環", () => {
  const graph: Graph = new Map(repoImports().map(({ file, imports }) => [file, imports.map((i) => i.to)]));

  it("走査が空振りしていない", () => {
    expect(graph.size).toBeGreaterThan(20);
    expect([...graph.values()].reduce((sum, deps) => sum + deps.length, 0)).toBeGreaterThan(20);
    const sample: Graph = new Map([
      ["a", ["b"]],
      ["b", ["a"]],
      ["c", ["a"]],
      ["d", ["d"]],
    ]);
    expect(findCycles(sample).map((c) => c.toSorted().join(","))).toEqual(["a,b", "d"]);
    expect(
      findCycles(
        new Map([
          ["a", ["b"]],
          ["b", []],
        ]),
      ),
    ).toEqual([]);
  });

  it("循環している import が無い", () => {
    const found = findCycles(graph).map((component) => component.map(relFromRepo).toSorted().join(" ↔ "));
    expect(found, "循環 import がある。共通の部分を別のモジュールへ切り出して片方向にする").toEqual([]);
  });
});
