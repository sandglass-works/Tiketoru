/**
 * eslint.config.ts をテストから使うための部品。テスト専用。
 */
import { ESLint } from "eslint";
import config from "../../eslint.config.ts";
import { REPO_ROOT } from "../../tests/lib/sources.ts";

// 最初の lint に設定とプラグインの読み込みが集中するので、テストの収集時に読み込んで共有する。
const settings = { overrideConfigFile: true, baseConfig: config } as const;

/** リポジトリの ESLint 設定を使い、対象のプロジェクトから tsconfig を読む。 */
export function repoEslint(root = REPO_ROOT): ESLint {
  return new ESLint({
    cwd: root,
    ...settings,
    overrideConfig: {
      files: ["**/*.{ts,tsx,mts}"],
      languageOptions: { parserOptions: { tsconfigRootDir: root } },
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
    ...settings,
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
