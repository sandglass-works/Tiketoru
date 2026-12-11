/**
 * `.gitignore` した作業の置き場（使い捨てのスクリプト・別ブランチの worktree・ビルドの出力）を、tsc・eslint・prettier・vitest が
 * 揃って無視すること。どれか1つが拾うと、リポジトリのコードは無傷なのに手元だけゲートが落ちる（CI はその置き場を持たないので
 * 気付きにくい）、または他のブランチのテストまで走る。
 *
 * 正は `.gitignore` の末尾 `/`（または `/*`）付きの行。判定は設定ファイルの文字列ではなく、各ツール自身の解決に聞く。
 */
import { readFileSync, statSync } from "node:fs";
import path, { join, matchesGlob } from "node:path";
import { ESLint } from "eslint";
import * as prettier from "prettier";
import { describe, expect, it } from "vitest";
import { EXCLUDE } from "../vitest.config.ts";
import { REPO_ROOT } from "./lib/sources.ts";
import { isRepoSource, parseTsconfig, relFromRepo, TSCONFIGS } from "./lib/ts-project.ts";

/** 各ツールが自力で扱う置き場。ここに入れてよいのは、どのツールも既定で無視すると確かめたものだけ。 */
const SELF_IGNORED = new Set(["node_modules"]);

/** tsc がわざと読む生成物と、その理由。 */
const TSC_READS: Readonly<Record<string, string>> = {
  ".cloudflare/types/": "cf が cloudflare.config.ts から生成する Workers の型。Worker 側の型検査に要る",
};

/** 中にテストファイルを持ちうる置き場（vitest からも外す）。worktree は別ブランチの丸ごとの写し。 */
const TEST_BEARING_DIRS = [".claude/worktrees", "scratch"];

const gitignoreLines = () =>
  readFileSync(join(REPO_ROOT, ".gitignore"), "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#") && !l.startsWith("!"));

/** `.gitignore` から作業の置き場（相対パス）を拾う。 */
export function ignoredDirs(lines: readonly string[]): string[] {
  const dirs = lines
    .filter((l) => /\/\*?$/.test(l) && !l.replace(/\/\*$/, "").includes("*"))
    .map((l) => l.replace(/^\/+/, "").replace(/\/\*?$/, ""))
    .filter((d) => d !== "" && !SELF_IGNORED.has(d));
  return [...new Set(dirs)];
}

/** 実在するディレクトリを指しているのに末尾 `/` が無い行（上の拾い方から漏れる）。 */
export function dirLinesMissingSlash(lines: readonly string[], isDir: (rel: string) => boolean): string[] {
  return lines.filter(
    (l) =>
      !l.includes("*") && !l.endsWith("/") && !SELF_IGNORED.has(l.replace(/^\/+/, "")) && isDir(l.replace(/^\/+/, "")),
  );
}

const isDir = (rel: string) => {
  try {
    return statSync(join(REPO_ROOT, rel)).isDirectory();
  } catch {
    return false;
  }
};

const DIRS = ignoredDirs(gitignoreLines());
/** 置き場に使い捨てのファイルを置いた状況のパス（実在しなくてよい）。 */
const probe = (dir: string, name = "probe.ts") => join(REPO_ROOT, dir, name);

describe(".gitignore した作業の置き場を品質ゲートが拾わない", () => {
  it("走査が空振りしていない", () => {
    expect(DIRS).toEqual(expect.arrayContaining(["scratch", ".claude/worktrees", "dist", "personal-memos"]));
    expect(ignoredDirs(["/tmp/", "a/*", "node_modules", "*.log", "b/**/c/", ".env*"])).toEqual(["tmp", "a"]);
    expect(dirLinesMissingSlash(["tests", "scratch/", "package.json", ".env*"], isDir)).toEqual(["tests"]);
  });

  it("ディレクトリを指す行に末尾 / が付いている（付け忘れると検査から漏れる）", () => {
    expect(
      dirLinesMissingSlash(gitignoreLines(), isDir),
      ".gitignore でディレクトリを指す行には末尾に / を付ける",
    ).toEqual([]);
  });

  it("tsc の対象に作業の置き場のファイルが入らない", () => {
    const leaked = TSCONFIGS.flatMap((name) =>
      parseTsconfig(name)
        .fileNames.filter(isRepoSource)
        .map((f) => relFromRepo(path.resolve(f)))
        .filter(
          (rel) => DIRS.some((d) => rel.startsWith(`${d}/`)) && !Object.keys(TSC_READS).some((r) => rel.startsWith(r)),
        )
        .map((rel) => `${name}: ${rel}`),
    );
    expect(leaked, "tsconfig の exclude に置き場を足す（tsc は .gitignore を読まない）").toEqual([]);
  });

  it.each(DIRS)("eslint が %s を無視する", async (dir) => {
    const eslint = new ESLint({ cwd: REPO_ROOT, flags: ["unstable_native_nodejs_ts_config"] });
    expect(await eslint.isPathIgnored(probe(dir)), `eslint.config.ts の globalIgnores に "${dir}/**" を足す`).toBe(
      true,
    );
  });

  it.each(DIRS)("prettier が %s を無視する", async (dir) => {
    const info = await prettier.getFileInfo(probe(dir), {
      ignorePath: [join(REPO_ROOT, ".gitignore"), join(REPO_ROOT, ".prettierignore")],
    });
    expect(info.ignored, `prettier が ${dir} を整形の対象にしている`).toBe(true);
  });

  it.each(TEST_BEARING_DIRS)("vitest が %s のテストを拾わない", (dir) => {
    expect(DIRS).toContain(dir);
    expect(
      EXCLUDE.some((g) => matchesGlob(`${dir}/x/a.test.ts`, g)),
      `vitest.config.ts の EXCLUDE に "${dir}/**" を足す`,
    ).toBe(true);
  });
});
