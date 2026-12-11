/**
 * 禁じた書き方のセレクタが「全形を拾い、許す形は通す」ことと、eslint.config.ts がそれを決めた範囲に掛けていることを見る。
 */
import { join } from "node:path";
import { ESLint, Linter } from "eslint";
import tseslint from "typescript-eslint";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../tests/lib/sources.ts";
import { ALLOWED_VALUES, SCRIPT_ARGS, type RestrictedSyntax } from "./restricted-syntax.ts";

const linter = new Linter();

/** 1行1形の見本。`// ✗` の付いた行だけが落ちるはず。 */
function expectFlagged(lines: readonly string[], group: readonly RestrictedSyntax[]) {
  const expected = lines.flatMap((line, i) => (line.includes("// ✗") ? [i + 1] : []));
  expect(expected.length).toBeGreaterThan(0);
  const messages = linter.verify(
    lines.join("\n"),
    [
      {
        files: ["**/*.ts"],
        languageOptions: { parser: tseslint.parser },
        rules: { "no-restricted-syntax": ["error", ...group] },
      },
    ],
    { filename: "sample.ts" },
  );
  expect([...new Set(messages.map((m) => m.line))]).toEqual(expected);
}

describe("禁じた書き方のセレクタ", () => {
  it("区分値: as で広げた includes を落とし、isAllowed と素の includes は通す", () => {
    expectFlagged(
      [
        `declare const KINDS: readonly ("a" | "b")[]; declare const v: string; declare function isAllowed(x: unknown, y: unknown): boolean;`,
        `export const a = (KINDS as readonly string[]).includes(v); // ✗`,
        `export const b = KINDS.includes(v as "a") ? (v as "a") : null; // ✗`,
        `export function c() { if (KINDS.includes(v as "a")) return v as "a"; return null; } // ✗`,
        `export function d() { if (KINDS.includes(v as "a")) { return v as "a"; } return null; } // ✗`,
        `export const e = isAllowed(KINDS, v);`,
        `export const f = ["a", "b"].includes(v);`,
        `export function g() { if (KINDS.includes(v as "a")) return true; return false; }`,
      ],
      ALLOWED_VALUES,
    );
  });

  it("スクリプトの引数: process.argv の手書きとフラグの比較を落とし、slice と入口の判定は通す", () => {
    expectFlagged(
      [
        `declare const args: string[]; declare const a: string;`,
        `export const x1 = process.argv.includes("--dry-run"); // ✗`,
        `export const x2 = process.argv[2]; // ✗`,
        `export const x3 = process.argv; // ✗`,
        `export const x4 = args.includes("--dry-run"); // ✗`,
        `export const x5 = args.indexOf("-n"); // ✗`,
        `export const x6 = args.includes("--"); // ✗`,
        `export const x7 = a.startsWith("--out="); // ✗`,
        `export const x8 = a === "--all"; // ✗`,
        `export function x9() { switch (a) { case "--all": return 1; default: return 0; } } // ✗`,
        `export const y1 = process.argv.slice(2);`,
        `export const y2 = process.argv[1];`,
        `export const y3 = a.startsWith("-1");`,
        `export const y4 = a === "staged";`,
      ],
      SCRIPT_ARGS,
    );
  });
});

describe("eslint.config.ts の範囲", () => {
  const eslint = new ESLint({ cwd: REPO_ROOT, flags: ["unstable_native_nodejs_ts_config"] });
  const ruleIds = async (rel: string, code: string) => {
    const [result] = await eslint.lintText(code, { filePath: join(REPO_ROOT, rel) });
    return [...new Set(result?.messages.map((m) => m.ruleId))];
  };
  const ARGV = `export const dry = process.argv.includes("--dry-run");\n`;
  const AS_INCLUDES = `declare const K: readonly "a"[]; declare const v: string;\nexport const ok = (K as readonly string[]).includes(v);\n`;

  it("process.argv の手書きは scripts/ で落ち、共通部品そのものとテストは通す", async () => {
    expect(await ruleIds("scripts/sample.ts", ARGV)).toEqual(["no-restricted-syntax"]);
    expect(await ruleIds("scripts/lib/args.ts", ARGV)).toEqual([]);
    expect(await ruleIds("scripts/sample.test.ts", ARGV)).toEqual([]);
  });

  it("as で広げた includes はどこでも落ち、isAllowed の中だけは通す", async () => {
    for (const rel of ["src/domain/sample.ts", "src/web/sample.tsx", "scripts/sample.ts", "tests/sample.test.ts"]) {
      expect(await ruleIds(rel, AS_INCLUDES), rel).toEqual(["no-restricted-syntax"]);
    }
    expect(await ruleIds("src/lib/collections.ts", AS_INCLUDES)).toEqual([]);
  });
});
