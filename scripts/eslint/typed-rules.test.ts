import { copyFile, mkdir, mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { REPO_ROOT } from "../../tests/lib/sources.ts";
import { repoEslint } from "./testing.ts";

it("実際の Worker 設定で、any と推論した宣言と放置した Promise をそれぞれの行で報告する", async () => {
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
  // Worker と同じ include・型設定で、見本をディスクから lint する。注文や Stripe の型はこの入力には要らない。
  await using project = await mkdtempDisposable(join(tmpdir(), "tiketoru-typed-lint-"));
  for (const name of ["tsconfig.base.json", "tsconfig.worker.json"]) {
    await copyFile(join(REPO_ROOT, name), join(project.path, name));
  }
  const file = "src/worker/index.ts";
  await mkdir(join(project.path, "src/worker"), { recursive: true });
  await writeFile(join(project.path, file), code);
  const [result] = await repoEslint(project.path).lintFiles([file]);
  const messages = result?.messages ?? [];
  const anyRule = "tiketoru/no-any-declaration";
  expect(messages.filter((m) => m.ruleId === anyRule).map((m) => m.line)).toEqual([1, 2, 5, 6, 7, 8, 9, 10, 11]);
  expect(messages.filter((m) => m.ruleId !== anyRule).map((m) => [m.ruleId, m.line])).toEqual([
    ["@typescript-eslint/no-floating-promises", 15],
  ]);
});
