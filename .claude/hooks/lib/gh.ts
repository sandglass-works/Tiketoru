/**
 * gh のコマンドから、GitHub へ出ていく中身（引数・本文のファイル・標準入力の本文）を集める。
 *
 * 2つの判定が使う: 公開の見張り（checks/public-text.ts）は中身を公開の規則へ当て、
 * マージの判定（checks/merge.ts）は `gh api graphql -F query=@file` のようにファイルで渡したマージの口を探す。
 * 書き込むコマンド（`WRITE_SUBCOMMANDS`）でなければ空。`gh api` は書き込みかを見分けず全部を返す。
 * ファイルを指す引数はパスそのものを返さない（手元の絶対パスの規則に、置き場のパスが当たるため）。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { positionalArgs, verbOf, type SimpleCommand } from "./shell.ts";

/** 本文を書き込むサブコマンド。`api` は別扱い（全部見る）。 */
const WRITE_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  issue: new Set(["create", "edit", "comment", "close", "reopen"]),
  pr: new Set(["create", "edit", "comment", "review", "close", "reopen", "merge"]),
  release: new Set(["create", "edit"]),
  gist: new Set(["create", "edit"]),
  repo: new Set(["create", "edit", "rename"]),
  label: new Set(["create", "edit"]),
  discussion: new Set(["create", "edit", "comment"]),
};

/** 値がファイルのパスである引数（サブコマンドごと）。 */
const FILE_FLAGS: Record<string, ReadonlySet<string>> = {
  issue: new Set(["--body-file", "-F"]),
  pr: new Set(["--body-file", "-F"]),
  release: new Set(["--notes-file", "-F"]),
  discussion: new Set(["--body-file"]),
  api: new Set(["--input"]),
};

const MAX_FILE_BYTES = 1024 * 1024;

function readText(cwd: string, path: string): string | undefined {
  const abs = resolve(cwd, path);
  if (!existsSync(abs) || !statSync(abs).isFile() || statSync(abs).size > MAX_FILE_BYTES) return undefined;
  return readFileSync(abs, "utf8");
}

export interface Piece {
  readonly source: string;
  readonly text: string;
}

/** GitHub へ出ていく中身。書き込むコマンドでなければ空。 */
export function outgoingPieces(command: SimpleCommand, cwd: string, stdinTexts: readonly string[]): Piece[] {
  if (verbOf(command) !== "gh") return [];
  const [group, sub] = positionalArgs(command);
  if (group === undefined) return [];
  const isApi = group === "api";
  if (!isApi && (sub === undefined || !WRITE_SUBCOMMANDS[group]?.has(sub))) return [];

  const fileFlags = FILE_FLAGS[group] ?? new Set<string>();
  const pieces: Piece[] = [];
  const args = command.argv.slice(command.argv.indexOf(isApi ? group : (sub ?? group)) + 1);
  const label = `gh ${group}${isApi ? "" : ` ${sub}`}`;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (fileFlags.has(flag)) {
      const path = eq > 0 ? arg.slice(eq + 1) : args[++i];
      if (path === "-") pieces.push(...stdinTexts.map((text) => ({ source: `${label} の標準入力`, text })));
      else if (path !== undefined) {
        const text = readText(cwd, path);
        if (text !== undefined) pieces.push({ source: `${label} の本文のファイル`, text });
      }
      continue;
    }
    // gh api の `-F key=@file` はファイルの中身を送る。
    const at = isApi ? /^(?:--(?:raw-)?field=)?[^=]+=@(.+)$/.exec(arg) : null;
    if (at?.[1] !== undefined) {
      const text = readText(cwd, at[1]);
      if (text !== undefined) pieces.push({ source: `${label} のファイルの項目`, text });
      continue;
    }
    // gist は位置引数がファイル。
    if (group === "gist" && !arg.startsWith("-")) {
      const text = readText(cwd, arg);
      if (text !== undefined) pieces.push({ source: `${label} のファイル`, text });
    }
    pieces.push({ source: `${label} の引数`, text: arg });
  }
  return pieces;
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

export function prCreateFlags(argv: readonly string[]): CreateFlags {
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
