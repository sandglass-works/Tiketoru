/**
 * 禁じた書き方のセレクタが「全形を拾い、許す形は通す」こと、eslint.config.ts がそれと推奨一式を決めた範囲に掛けていること、
 * 台帳の例外に名指ししたファイルにその項目が実際に当たることを見る。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Linter } from "eslint";
import tseslint from "typescript-eslint";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../tests/lib/sources.ts";
import { repoEslint, untypedEslint } from "./testing.ts";
import { ALLOWED_VALUES, RESTRICTED, SCRIPT_ARGS, type RestrictedSyntax } from "./restricted-syntax.ts";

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
  const eslint = untypedEslint();
  const ruleIds = async (rel: string, code: string) => {
    const [result] = await eslint.lintText(code, { filePath: join(REPO_ROOT, rel) });
    return [...new Set(result?.messages.map((m) => m.ruleId))];
  };
  const ARGV = `export const dry = process.argv.includes("--dry-run");\n`;
  it("主体のロールを左右どちらから比較しても落とす", async () => {
    for (const comparison of ['actor.role === "member"', '"staff" !== actor.role']) {
      expect(await ruleIds("src/worker/example.ts", `export const ok = ${comparison};`)).toEqual(["scan/direct-role"]);
    }
  });
  const AS_INCLUDES = `declare const K: readonly "a"[]; declare const v: string;\nexport const ok = (K as readonly string[]).includes(v);\n`;

  it("process.argv の手書きは scripts/ で落ち、テストは通す", async () => {
    expect(await ruleIds("scripts/sample.ts", ARGV)).toEqual(["scan/script-args"]);
    expect(await ruleIds("scripts/sample.test.ts", ARGV)).toEqual([]);
  });

  it("個別にブラウザを開くときも共通の言語設定を渡す", async () => {
    const rel = "scripts/example.ts";
    expect(await ruleIds(rel, "chromium.launch({ headless: true });")).toEqual(["scan/browser-language"]);
    expect(await ruleIds(rel, "browser.newContext({});")).toEqual(["scan/browser-language"]);
    expect(
      await ruleIds(rel, "chromium.launch(launchLanguage()); browser.newContext(contextLanguage('UTC'));"),
    ).toEqual([]);
  });

  it("as で広げた includes はどこでも落ち、isAllowed の中だけは通す", async () => {
    for (const rel of ["src/domain/sample.ts", "src/web/sample.tsx", "scripts/sample.ts", "tests/sample.test.ts"]) {
      expect(await ruleIds(rel, AS_INCLUDES), rel).toEqual(["scan/allowed-values"]);
    }
    expect(await ruleIds("src/lib/collections.ts", AS_INCLUDES)).toEqual([]);
  });

  it("推奨一式と型情報つきの3本が全体に、react-hooks が画面にだけ掛かる", async () => {
    const real = repoEslint();
    const rules = async (rel: string) =>
      Object.entries(
        ((await real.calculateConfigForFile(join(REPO_ROOT, rel))) as { rules?: Linter.RulesRecord }).rules ?? {},
      )
        .filter(([, v]) => ["error", 2].includes(Array.isArray(v) ? v[0] : v))
        .map(([k]) => k);
    for (const rel of ["src/worker/index.ts", "src/web/App.tsx", "tests/layers.test.ts", "scripts/lib/args.ts"]) {
      expect(await rules(rel), rel).toEqual(
        expect.arrayContaining([
          "no-debugger",
          "@typescript-eslint/no-unused-vars",
          "@typescript-eslint/no-floating-promises",
          "@typescript-eslint/no-misused-promises",
          "@typescript-eslint/await-thenable",
        ]),
      );
    }
    expect(await rules("src/web/App.tsx")).toContain("react-hooks/rules-of-hooks");
    // 型情報が実際に引けている（tsconfig に入っているパスで、放置した Promise を落とす）。
    const [result] = await repoEslint().lintText("async function f() {}\nvoid 0;\nf();\n", {
      filePath: join(REPO_ROOT, "src/worker/index.ts"),
    });
    expect(result?.messages.map((m) => m.ruleId)).toEqual(["@typescript-eslint/no-floating-promises"]);
    expect(await rules("src/worker/index.ts")).not.toContain("react-hooks/rules-of-hooks");
  });
});

describe("台帳の例外", () => {
  /** glob でなくファイルを名指しした例外。 */
  const named = RESTRICTED.flatMap((item) =>
    (item.ignores ?? []).filter((g) => !/[*?{[]/.test(g)).map((rel) => ({ item, rel })),
  );

  it("走査が空振りしていない", () => {
    expect(named.length).toBeGreaterThan(0);
  });

  it.each(named.map(({ item, rel }) => [item.name, rel, item] as const))(
    "scan/%s の例外 %s には、その項目が実際に当たる（要らなくなった例外を残さない）",
    (_name, rel, item) => {
      const messages = linter.verify(
        readFileSync(join(REPO_ROOT, rel), "utf8"),
        [
          {
            files: ["**/*.{ts,tsx,mts}"],
            languageOptions: { parser: tseslint.parser },
            rules: { "no-restricted-syntax": ["error", ...item.selectors] },
          },
        ],
        { filename: rel },
      );
      expect(messages.length, `${rel} は例外が要らない。ignores から外す`).toBeGreaterThan(0);
    },
  );
});
