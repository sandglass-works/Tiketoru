/**
 * eslint の設定。1ファイルで決まる規約はここ、台帳・「在ること」・複数ファイルの突き合わせは走査テスト（分担は docs/testing.md）。
 *
 * - 推奨一式: eslint と typescript-eslint の recommended。画面には react-hooks の recommended。
 * - 型情報つき: 約束（Promise）の扱いと、any に落ちた宣言。recommendedTypeChecked 一式は既存のコードとの衝突が大きく、効き目の割に重い。
 * - 自前: 1ファイルの行数の上限、any に落ちた宣言、禁じた書き方の台帳（scripts/eslint/）。
 *
 * 警告も落とす（`pnpm lint` の `--max-warnings 0`）。警告は CI を落とさないので、誰も直さない。
 * 設定が決めた範囲に掛かっていることは scripts/eslint/*.test.ts が見る。
 */
import js from "@eslint/js";
import type { ESLint, Linter } from "eslint";
import { defineConfig, globalIgnores } from "eslint/config";
import { builtinRules } from "eslint/use-at-your-own-risk";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";
import { MAX_LINES_LEDGER } from "./scripts/eslint/max-lines-ledger.ts";
import { MAX_LINES, maxLinesRule } from "./scripts/eslint/max-lines.ts";
import { noAnyDeclaration } from "./scripts/eslint/no-any-declaration.ts";
import { RESTRICTED } from "./scripts/eslint/restricted-syntax.ts";
import { TSCONFIGS } from "./tests/lib/ts-project.ts";

const TS = "**/*.{ts,tsx,mts}";
const TESTS = ["**/*.test.ts", "**/*.test.tsx"];

const restrictedSyntax = builtinRules.get("no-restricted-syntax");
if (restrictedSyntax === undefined) throw new Error("eslint の組み込みルール no-restricted-syntax が見つからない");

/** 禁じた書き方の台帳の項目を、それぞれ別名のルールとして載せるプラグイン。 */
const scanPlugin: ESLint.Plugin = {
  rules: Object.fromEntries(RESTRICTED.map((item) => [item.name, restrictedSyntax])),
};

export default defineConfig(
  // .gitignore と同じ作業用・生成物の置き場（eslint は .gitignore を読まない。漏れは tests/quality-gate-ignores.test.ts）。
  globalIgnores([
    ".claude/worktrees/**",
    "scratch/**",
    "personal-memos/**",
    "dist/**",
    ".cloudflare/**",
    ".wrangler/**",
    "screenshots/**",
    ".playwright-mcp/**",
  ]),
  {
    files: [TS],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    languageOptions: {
      parser: tseslint.parser,
      // 型情報は `pnpm typecheck` と同じ tsconfig から引く（どれにも入らないファイルは typecheck-coverage が落とす）。
      parserOptions: { project: [...TSCONFIGS], tsconfigRootDir: import.meta.dirname },
    },
    plugins: {
      tiketoru: { rules: { "max-lines": maxLinesRule, "no-any-declaration": noAnyDeclaration } },
      scan: scanPlugin,
    },
    rules: {
      "tiketoru/no-any-declaration": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/await-thenable": "error",
      // `_` で始まる名前は「使わないと分かって受けている」印として通す。
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
    },
  },
  ...RESTRICTED.map((item): Linter.Config => ({
    files: [...item.files],
    ignores: [...(item.ignores ?? [])],
    rules: { [`scan/${item.name}`]: ["error", ...item.selectors] },
  })),
  {
    // 1ファイルの行数の上限（scripts/eslint/max-lines.ts）。テストは見本の入力を並べるので長いのが自然で、外す。
    files: ["src/**/*.{ts,tsx}", "scripts/**/*.ts", ".claude/hooks/**/*.ts"],
    ignores: TESTS,
    rules: { "tiketoru/max-lines": ["error", { max: MAX_LINES, root: import.meta.dirname, ledger: MAX_LINES_LEDGER }] },
  },
  {
    files: ["src/web/**/*.{ts,tsx}"],
    extends: [reactHooks.configs.flat.recommended],
    rules: {
      "no-restricted-globals": ["error", "alert", "confirm"],
      "no-restricted-properties": [
        "error",
        ...["window", "globalThis", "self"].flatMap((object) =>
          ["alert", "confirm"].map((property) => ({ object, property, message: "ConfirmDialog を使う" })),
        ),
      ],
    },
  },
);
