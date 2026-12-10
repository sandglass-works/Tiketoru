/**
 * 手元の語の一覧（`public-guard.local.txt`）を読み、一般の規則に上乗せする規則にする。
 *
 * 一覧は gitignore 済みで、本体のクローンの頂点に1つだけ置く。worktree の中から呼ばれても本体の一覧を読む
 * （gitignore したファイルは worktree に写らないため）。git を子プロセスで起こさないのは、
 * Bash を呼ぶたびに走るエージェントのフックを軽く保つため。
 *
 * 書式: 1行1つ。`#` で始まる行と空行は飛ばす。そのままの語は大文字小文字を区別しない部分一致、
 * `re:` で始まる行は正規表現（フラグ `iu`）。報告には語そのものを出さず、一覧の行番号だけを出す。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { GENERIC_RULES, regexRule, type Rule } from "./rules.ts";

export const LOCAL_LIST_FILE = "public-guard.local.txt";
/** テストが一覧の場所を差し替えるための env。 */
export const LOCAL_LIST_ENV = "PUBLIC_GUARD_LOCAL_FILE";

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function parseLocalList(text: string): Rule[] {
  const rules: Rule[] = [];
  text.split("\n").forEach((raw, i) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    const name = `手元の語の一覧の${i + 1}行目`;
    if (line.startsWith("re:")) {
      try {
        rules.push(regexRule(name, new RegExp(line.slice(3), "iu")));
      } catch {
        throw new Error(`${LOCAL_LIST_FILE} の ${i + 1} 行目の正規表現が読めない`);
      }
      return;
    }
    rules.push(regexRule(name, new RegExp(escapeRegExp(line), "iu")));
  });
  return rules;
}

/** `dir` を含む作業ツリーの、本体のクローンの頂点。linked worktree なら `.git` ファイルから辿る。git の外なら `undefined`。 */
export function mainCheckoutRoot(dir: string): string | undefined {
  let current = resolve(dir);
  for (;;) {
    const dotGit = join(current, ".git");
    if (existsSync(dotGit)) {
      if (statSync(dotGit).isDirectory()) return current;
      const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
      if (gitdir === undefined) return undefined;
      const worktreeGitDir = resolve(current, gitdir);
      const commondirFile = join(worktreeGitDir, "commondir");
      const commonDir = existsSync(commondirFile)
        ? resolve(worktreeGitDir, readFileSync(commondirFile, "utf8").trim())
        : worktreeGitDir;
      return dirname(commonDir);
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** 一覧のパス。env の指定が勝つ。 */
export function localListPath(fromDir: string): string | undefined {
  const fromEnv = process.env[LOCAL_LIST_ENV];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  const root = mainCheckoutRoot(fromDir);
  return root === undefined ? undefined : join(root, LOCAL_LIST_FILE);
}

export interface LoadedRules {
  readonly rules: readonly Rule[];
  /** 手元の一覧を読めたか。読めなければ一般の規則だけで動く（CI と、一覧を置いていないマシン）。 */
  readonly hasLocalList: boolean;
}

/** 一般の規則に、手元の一覧があれば上乗せして返す。 */
export function loadRules(fromDir: string): LoadedRules {
  const path = localListPath(fromDir);
  if (path === undefined || !existsSync(path)) return { rules: GENERIC_RULES, hasLocalList: false };
  return { rules: [...GENERIC_RULES, ...parseLocalList(readFileSync(path, "utf8"))], hasLocalList: true };
}
