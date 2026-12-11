/**
 * eslint.config.ts をテストから使うための部品。テスト専用。
 */
import { ESLint } from "eslint";
import { REPO_ROOT } from "../../tests/lib/sources.ts";

const FLAGS = ["unstable_native_nodejs_ts_config"];

/**
 * リポジトリの設定の eslint（範囲の確かめ・`calculateConfigForFile`・実在するパスでの `lintText` 用）。
 *
 * typescript-eslint は `CI=true` のとき、型情報のプログラムをディスクの中身から1回だけ作る（single run）。すると
 * `lintText` に渡した見本の中身には型が引けず、型情報つきのルールが黙って何も言わない（CI でだけ落ちた）。テストでは切る。
 */
export function repoEslint(): ESLint {
  return new ESLint({
    cwd: REPO_ROOT,
    flags: FLAGS,
    overrideConfig: {
      files: ["**/*.{ts,tsx,mts}"],
      languageOptions: { parserOptions: { disallowAutomaticSingleRunInference: true } },
    },
  });
}

/**
 * 見本の中身を、まだ無いパスとして lint するための eslint。型情報はどれかの tsconfig に入っているファイルにしか
 * 引けないので外し、型情報つきのルールも切る。ほかの設定（範囲・台帳・行数）はそのまま効く。
 */
export function untypedEslint(): ESLint {
  return new ESLint({
    cwd: REPO_ROOT,
    flags: FLAGS,
    overrideConfig: {
      files: ["**/*.{ts,tsx,mts}"],
      languageOptions: { parserOptions: { project: null } },
      rules: {
        "tiketoru/no-any-declaration": "off",
        "@typescript-eslint/no-floating-promises": "off",
        "@typescript-eslint/no-misused-promises": "off",
        "@typescript-eslint/await-thenable": "off",
      },
    },
  });
}
