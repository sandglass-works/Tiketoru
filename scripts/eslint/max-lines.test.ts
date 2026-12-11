import { existsSync } from "node:fs";
import { join } from "node:path";
import { ESLint, Linter } from "eslint";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../tests/lib/sources.ts";
import { MAX_LINES_LEDGER } from "./max-lines-ledger.ts";
import { ceilingFor, judge, MAX_LINES, maxLinesRule } from "./max-lines.ts";

describe("行数の判定", () => {
  it("台帳に無いファイルは上限を超えたら落とす", () => {
    expect(judge(400, 400, undefined)).toBeNull();
    expect(judge(401, 400, undefined)?.messageId).toBe("exceed");
  });

  it("台帳のファイルは天井を超えた・上限以下になった・天井を下げられるで落とす", () => {
    expect(judge(551, 400, 550)?.messageId).toBe("overCeiling");
    expect(judge(550, 400, 550)).toBeNull();
    expect(judge(501, 400, 550)).toBeNull();
    expect(judge(500, 400, 550)).toEqual({ messageId: "lowerCeiling", data: { lines: 500, ceiling: 550, next: 500 } });
    expect(judge(400, 400, 550)?.messageId).toBe("removeFromLedger");
  });

  it("天井は 50 行単位で切り上げる", () => {
    expect([ceilingFor(401), ceilingFor(450), ceilingFor(451)]).toEqual([450, 450, 500]);
  });
});

describe("eslint のルールとして", () => {
  const linter = new Linter({ cwd: "/repo" });
  const lint = (code: string, ledger: Record<string, number> = {}) =>
    linter.verify(
      code,
      [
        {
          files: ["**/*.js"],
          plugins: { tiketoru: { rules: { "max-lines": maxLinesRule } } },
          rules: { "tiketoru/max-lines": ["error", { max: 3, root: "/repo", ledger }] },
        },
      ],
      { filename: "/repo/src/a.js" },
    );

  it("コメントと空行を数えない", () => {
    const code = [
      "// コメント",
      "/**",
      " * 説明",
      " */",
      "const a = 1;",
      "",
      "const b = 2; // 行末",
      "",
      "const c = a + b;",
      "",
    ].join("\n");
    expect(lint(code)).toEqual([]);
    expect(lint(`${code}export { c };\n`).map((m) => m.message)).toEqual([
      expect.stringContaining("4 行で、上限 3 行を超えた"),
    ]);
  });

  it("台帳のキーはルートからの相対パスで引く", () => {
    const code = "const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n";
    expect(lint(code, { "src/a.js": 50 })).toEqual([]);
    expect(lint(code, { "src/a.js": 100 }).map((m) => m.message)).toEqual([
      expect.stringContaining("天井を 100 から 50 に下げる"),
    ]);
  });
});

describe("eslint.config.ts の範囲", () => {
  const eslint = new ESLint({ cwd: REPO_ROOT, flags: ["unstable_native_nodejs_ts_config"] });
  const hasRule = async (rel: string) =>
    "tiketoru/max-lines" in (((await eslint.calculateConfigForFile(rel)) as { rules?: object }).rules ?? {});

  it("アプリ・スクリプト・フックに掛かり、テストには掛からない", async () => {
    expect(await hasRule("src/worker/index.ts")).toBe(true);
    expect(await hasRule("src/web/App.tsx")).toBe(true);
    expect(await hasRule("scripts/lib/args.ts")).toBe(true);
    expect(await hasRule(".claude/hooks/pre-tool-use.ts")).toBe(true);
    expect(await hasRule("src/lib/collections.test.ts")).toBe(false);
  });

  it("上限を超えたファイルを実際に落とす", async () => {
    const code = Array.from({ length: MAX_LINES + 1 }, (_, i) => `export const v${i} = ${i};`).join("\n");
    const [result] = await eslint.lintText(code, { filePath: join(REPO_ROOT, "src/lib/too-long.ts") });
    expect(result?.messages.map((m) => m.ruleId)).toEqual(["tiketoru/max-lines"]);
  });
});

describe("台帳", () => {
  it("上限より大きい天井だけを、在るファイルに対して持つ", () => {
    const stale = Object.entries(MAX_LINES_LEDGER).flatMap(([rel, ceiling]) => [
      ...(existsSync(join(REPO_ROOT, rel)) ? [] : [`${rel}（ファイルが無い）`]),
      ...(ceiling > MAX_LINES ? [] : [`${rel}（天井 ${ceiling} が上限 ${MAX_LINES} 以下）`]),
    ]);
    expect(stale, "scripts/eslint/max-lines-ledger.ts から消えたファイル・上限以下の行を外す").toEqual([]);
  });
});
