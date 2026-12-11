/**
 * eslint の設定。いまは自前のルールだけを掛ける最小の形（行数の上限・区分値の as・スクリプトの引数の手書き）。
 * 推奨ルール一式・整形・型情報つきのルールは #8（テストの層と品質ゲート）で足す。
 * 中身と理由は scripts/eslint/ の各ファイル。設定が決めた範囲に掛かっていることは scripts/eslint/*.test.ts が見る。
 */
import type { Linter } from "eslint";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";
import { MAX_LINES_LEDGER } from "./scripts/eslint/max-lines-ledger.ts";
import { MAX_LINES, maxLinesRule } from "./scripts/eslint/max-lines.ts";
import { ALLOWED_VALUES, SCRIPT_ARGS, type RestrictedSyntax } from "./scripts/eslint/restricted-syntax.ts";

const TS = "**/*.{ts,tsx,mts}";
const TESTS = ["**/*.test.ts", "**/*.test.tsx"];

/** `no-restricted-syntax` は後に書いた設定が前を上書きする（足し合わせない）。範囲ごとに使う組を全部並べる。 */
const restricted = (...groups: (readonly RestrictedSyntax[])[]): Linter.RulesRecord => ({
  "no-restricted-syntax": ["error", ...groups.flat()],
});

export default defineConfig(
  // .gitignore と同じ作業用・生成物の置き場（eslint は .gitignore を読まない）。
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
    languageOptions: { parser: tseslint.parser },
    plugins: { tiketoru: { rules: { "max-lines": maxLinesRule } } },
    rules: restricted(ALLOWED_VALUES),
  },
  {
    // 1ファイルの行数の上限（scripts/eslint/max-lines.ts）。テストは見本の入力を並べるので長いのが自然で、外す。
    files: ["src/**/*.{ts,tsx}", "scripts/**/*.ts", ".claude/hooks/**/*.ts"],
    ignores: TESTS,
    rules: { "tiketoru/max-lines": ["error", { max: MAX_LINES, root: import.meta.dirname, ledger: MAX_LINES_LEDGER }] },
  },
  {
    files: ["scripts/**/*.ts"],
    ignores: ["scripts/lib/args.ts", ...TESTS],
    rules: restricted(ALLOWED_VALUES, SCRIPT_ARGS),
  },
  // 寄せ先そのものの中だけは、禁じた形で書く（重さだけを書くと前の設定の中身が残るので off にする）。
  { files: ["src/lib/collections.ts"], rules: { "no-restricted-syntax": "off" } },
);
