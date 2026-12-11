/**
 * 重い判断（依存の追加・新しいテーブル・新しい層）を含む PR を、設計メモへのリンク無しでは作らせない。
 *
 * なぜ要るか: エージェントは目の前の依頼を最小の差分で動かすことを優先し、依存・テーブル・層を「とりあえず」足す。
 * どれも後から戻すのが高くつくので、issue に設計メモ（`## 設計メモ`）を書いて人の承認を取ってから作る（skill `start`）。
 * 手順書に書くだけだと読み飛ばせるので、PR を作る口で機械的に止める。
 *
 * 線（ここが1箇所で持つ。仕様 design-gate の D5・D6。決めた記録は docs/design/choices.md）:
 *   - 依存: 差分の package.json で、dependencies・devDependencies・optionalDependencies・peerDependencies の名前が増えた
 *   - テーブル: `.sql` の追加行に `CREATE TABLE`、または `src/` の `.ts`（テストを除く）の追加行に Drizzle の `pgTable(`
 *   - 層: 比べる先に無かった `src/` 直下のディレクトリができた
 * どれかに当たり、PR の本文（直書き・ファイル・ヒアドキュメント）に issue コメントへのリンク（`#issuecomment-`）が無ければ止める。
 *
 * 比べる先は `--base`（無ければ main）の `origin/<base>`、無ければローカルの `<base>`。
 * 判定できないとき（場所が分からない・`--repo` で別のリポジトリ・git が答えない・比べる先が無い）は素通り。
 * git を子プロセスで起こすのは `gh pr create` のときだけ（他の Bash の呼び出しを重くしない）。
 */
import { execFileSync } from "node:child_process";
import { posix } from "node:path";
import { outgoingPieces } from "../lib/gh.ts";
import { positionalArgs, verbOf, type SimpleCommand } from "../lib/shell.ts";
import type { Check } from "../lib/types.ts";

const DEFAULT_BASE = "main";
const GIT_TIMEOUT_MS = 10_000;
const MEMO_LINK = /#issuecomment-\d+/;
const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;
const CREATE_TABLE = /\bcreate\s+table\b/i;
const PG_TABLE = /\bpgTable\s*\(/;

export const designMemoCheck: Check = ({ commands }) => {
  const stdinTexts = (commands ?? []).flatMap((c) => c.stdinTexts);
  for (const command of commands ?? []) {
    if (verbOf(command) !== "gh") continue;
    const [group, sub] = positionalArgs(command);
    if (group !== "pr" || sub !== "create") continue;
    const reason = judge(command, stdinTexts);
    if (reason !== undefined) return reason;
  }
  return undefined;
};

function judge(command: SimpleCommand, stdinTexts: readonly string[]): string | undefined {
  const dir = command.cwd;
  if (dir === undefined) return undefined;
  const flags = createFlags(command.argv);
  if (flags.repo !== undefined) return undefined;
  const pieces = outgoingPieces(command, dir, stdinTexts);
  if (pieces.some((p) => MEMO_LINK.test(p.text))) return undefined;

  const head = flags.head ?? "HEAD";
  const base = flags.base ?? DEFAULT_BASE;
  const baseRef = [`origin/${base}`, base].find((ref) => git(dir, ["rev-parse", "--verify", "--quiet", ref]));
  if (baseRef === undefined) return undefined;
  const from = git(dir, ["merge-base", baseRef, head])?.trim();
  if (from === undefined || from === "") return undefined;

  const found = [
    ...addedDependencies(dir, from, head),
    ...addedTables(dir, from, head),
    ...addedLayers(dir, from, head),
  ];
  if (found.length === 0) return undefined;
  return [
    "この PR は重い判断を含むので、設計メモの承認が要ります（skill `start` の「設計メモ」）。",
    ...found.map((f) => `- ${f}`),
    "issue に `## 設計メモ` をコメントして承認を取り、そのコメントの URL（`#issuecomment-`）を PR 本文の「設計メモ」の節に書いてから作り直してください。",
  ].join("\n");
}

interface CreateFlags {
  readonly base?: string;
  readonly head?: string;
  readonly repo?: string;
}

const FLAG_NAMES: Record<string, keyof CreateFlags> = {
  "--base": "base",
  "-B": "base",
  "--head": "head",
  "-H": "head",
  "--repo": "repo",
  "-R": "repo",
};

function createFlags(argv: readonly string[]): CreateFlags {
  const out: { -readonly [K in keyof CreateFlags]?: string } = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const key = FLAG_NAMES[eq > 0 ? arg.slice(0, eq) : arg];
    if (key === undefined) continue;
    const value = eq > 0 ? arg.slice(eq + 1) : argv[++i];
    if (value !== undefined && value !== "") out[key] = value;
  }
  return out;
}

/** git の標準出力。失敗したら `undefined`。 */
function git(dir: string, args: readonly string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
}

function dependencyNames(text: string | undefined): Set<string> {
  if (text === undefined) return new Set();
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    return new Set(
      DEP_FIELDS.flatMap((field) => {
        const deps = json[field];
        return typeof deps === "object" && deps !== null ? Object.keys(deps) : [];
      }),
    );
  } catch {
    return new Set();
  }
}

function addedDependencies(dir: string, from: string, head: string): string[] {
  const files = (git(dir, ["diff", "--name-only", from, head, "--", "*package.json"]) ?? "")
    .split("\n")
    .filter((f) => posix.basename(f) === "package.json");
  return files.flatMap((file) => {
    const before = dependencyNames(git(dir, ["show", `${from}:${file}`]));
    const after = dependencyNames(git(dir, ["show", `${head}:${file}`]));
    return [...after].filter((name) => !before.has(name)).map((name) => `依存の追加: ${name}（${file}）`);
  });
}

function addedTables(dir: string, from: string, head: string): string[] {
  const diff = git(dir, ["diff", "--no-color", "--no-ext-diff", "-U0", from, head, "--", "*.sql", "src/*.ts"]) ?? "";
  const found = new Set<string>();
  let file = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      file = line.startsWith("+++ b/") ? line.slice("+++ b/".length) : "";
      continue;
    }
    if (!line.startsWith("+") || file === "") continue;
    const added = line.slice(1);
    const isSql = file.endsWith(".sql") && CREATE_TABLE.test(added);
    const isSchema = file.endsWith(".ts") && !/\.test\.ts$/.test(file) && PG_TABLE.test(added);
    if (isSql || isSchema) found.add(`新しいテーブル: ${file}`);
  }
  return [...found];
}

function srcDirs(dir: string, rev: string): Set<string> {
  const out = git(dir, ["ls-tree", "-d", "--name-only", rev, "src/"]) ?? "";
  return new Set(out.split("\n").filter((d) => d !== ""));
}

function addedLayers(dir: string, from: string, head: string): string[] {
  const before = srcDirs(dir, from);
  return [...srcDirs(dir, head)].filter((d) => !before.has(d)).map((d) => `新しい層: ${d}/`);
}
