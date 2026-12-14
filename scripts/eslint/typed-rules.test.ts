import { expect, it } from "vitest";
import { repoEslint } from "./testing.ts";

it("実際の Worker 設定で、any と推論した宣言と放置した Promise をそれぞれの行で報告する", async () => {
  // 型付き lint は Worker の tsconfig 全体を読むため、両方の違反を同じ入力で確かめる。
  const code = [
    'const raw = JSON.parse("{}");',
    'const { nested: [item] } = JSON.parse("{}");',
    'const typed: unknown = JSON.parse("{}");',
    "const value = 42;",
    "declare const consume: (fn: (arg: ReturnType<typeof JSON.parse>) => void) => void;",
    "consume(arg => void arg);",
    'class Box { data = JSON.parse("{}"); }',
    'const { short } = JSON.parse("{}");',
    'const record = { field: JSON.parse("{}") };',
    "type Alias = ReturnType<typeof JSON.parse>;",
    "interface Shape { value: Alias }",
    "export { raw, item, typed, value, Box, short, record, type Shape };",
    "async function f() {}",
    "void 0;",
    "f();",
  ].join("\n");
  const [result] = await repoEslint().lintText(code, { filePath: "src/worker/index.ts" });
  const messages = result?.messages ?? [];
  const anyRule = "tiketoru/no-any-declaration";
  expect(messages.filter((m) => m.ruleId === anyRule).map((m) => m.line)).toEqual([1, 2, 5, 6, 7, 8, 9, 10, 11]);
  expect(messages.filter((m) => m.ruleId !== anyRule).map((m) => [m.ruleId, m.line])).toEqual([
    ["@typescript-eslint/no-floating-promises", 15],
  ]);
});
