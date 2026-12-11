import { expect, it } from "vitest";
import { repoEslint } from "./testing.ts";

it("型検査器が any と推論した変数・分割代入・引数・プロパティを宣言位置で報告する", async () => {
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
  ].join("\n");
  const [result] = await repoEslint().lintText(code, { filePath: "src/worker/index.ts" });
  const messages = result?.messages.filter((m) => m.ruleId === "tiketoru/no-any-declaration");
  expect(messages?.map((m) => m.line)).toEqual([1, 2, 5, 6, 7, 8, 9, 10, 11]);
});
