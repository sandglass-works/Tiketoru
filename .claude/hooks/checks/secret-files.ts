/**
 * 手元の秘密のファイル（`.env*`・Cloudflare の `.dev.vars*`）を、エージェントが読み書きできないようにする。
 *
 * なぜ要るか:
 *   settings.json の deny（`Read(./.env)` など）は名前を列挙した分しか塞がず、Bash の deny は先頭一致なので
 *   `grep KEY .env`・`X=$(cat .dev.vars)` のように途中にファイル名が来る形を捕まえられない。
 *   `Read(./.env*)` で一括に塞ぐと、雛形（`.env.example`）を allow で戻せない（deny が勝つ）。
 *   だから「どの名前が秘密か」はここ1箇所で決め、Read 系の道具と Bash の両方を見る。
 *
 * あわせて、GitHub のトークンを画面へ出す `gh auth token`・`gh auth status --show-token` も止める。
 * トークンが取れれば、フックの外（curl）からマージも削除もできる。
 *
 * 通すもの: 雛形（`SECRET_EXCEPTIONS`）・有無を見るだけのコマンド（`ls`・`test`）・
 *   `gh` の引用符の中（PR 本文にファイル名を書くのは普通）・中身を読まない git のサブコマンド。
 * 網羅はできない（変数で名前を組み立てれば通る）。塞ぐのはうっかりの読み取りで、意図的な回避は指示書で禁じている。
 */
import { gitSubcommand, positionalArgs, verbOf, type SimpleCommand } from "../lib/shell.ts";
import { stringField, type Check } from "../lib/types.ts";

const SECRET_PREFIXES = [".env", ".dev.vars"];
export const SECRET_EXCEPTIONS = new Set([".env.example", ".dev.vars.example"]);
const LISTERS = new Set(["ls", "test", "[", "stat"]);
/** ファイルの中身を出しうる git のサブコマンド。それ以外（status・check-ignore・add など）は通す。 */
const GIT_READERS = new Set(["diff", "show", "cat-file", "blame", "grep"]);
/** 道具ごとの、ファイルを指す項目。Grep の `pattern` は検索語なので見ない。 */
const FILE_FIELDS: Record<string, readonly string[]> = {
  Glob: ["pattern", "path"],
  Grep: ["path", "glob"],
};
const DEFAULT_FILE_FIELDS = ["file_path", "notebook_path"];

export function isSecretName(path: string): boolean {
  const base = path.split("/").pop() ?? path;
  if (SECRET_EXCEPTIONS.has(base)) return false;
  return SECRET_PREFIXES.some((p) => base === p || base.startsWith(`${p}.`) || base.startsWith(`${p}*`));
}

/** `--file=.env`・`A=.env`・`a,.env` の中のファイル名も拾う。 */
function secretIn(value: string): string | undefined {
  return value.split(/[=:,]/).find((piece) => isSecretName(piece));
}

const reason = (hit: string) =>
  `「${hit}」は手元の秘密のファイルなので、エージェントからは読み書きできません。回避策を探さず、値が要るなら人に頼んでください。` +
  `雛形は ${[...SECRET_EXCEPTIONS].join("・")}（読める）。`;

const TOKEN_REASON =
  "GitHub のトークンを出す操作は、エージェントからは実行できません（取れればフックの外からマージも削除もできる）。" +
  "gh の操作は gh のコマンドのまま使ってください。ログインの状態だけなら `gh auth status`。";

function printsToken(command: SimpleCommand): boolean {
  if (verbOf(command) !== "gh") return false;
  const [group, sub] = positionalArgs(command);
  if (group !== "auth") return false;
  return sub === "token" || (sub === "status" && command.argv.some((a) => a === "--show-token" || a === "-t"));
}

export const secretFilesCheck: Check = ({ tool, toolInput, commands }) => {
  if (tool !== "Bash") {
    for (const field of FILE_FIELDS[tool] ?? DEFAULT_FILE_FIELDS) {
      const value = stringField(toolInput, field);
      if (value !== undefined && isSecretName(value)) return reason(value);
    }
    return undefined;
  }
  for (const command of commands ?? []) {
    if (printsToken(command)) return TOKEN_REASON;
    const verb = verbOf(command);
    if (verb !== undefined && LISTERS.has(verb)) continue;
    const git = gitSubcommand(command);
    if (git && !GIT_READERS.has(git.sub)) continue;
    const skipQuoted = verb === "gh";
    for (const [i, arg] of command.argv.entries()) {
      if (skipQuoted && command.quoted[i]) continue;
      const hit = secretIn(arg);
      if (hit !== undefined) return reason(hit);
    }
    for (const target of command.redirectTargets) {
      const hit = secretIn(target);
      if (hit !== undefined) return reason(hit);
    }
  }
  return undefined;
};
