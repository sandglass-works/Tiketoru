/**
 * issue・PR・コメント・リリースなど、GitHub に書き込む本文を、送る前に公開の見張りの規則へ当てる。
 *
 * なぜ要るか: コミットは git のフック（.husky/）が見るが、issue と PR の本文・コメントは git を通らない。
 * 書き込んだ時点で誰でも読め、編集しても編集の履歴に残る。だから送る前に止める。
 *
 * 見るもの: 書き込む gh のコマンド（`WRITE_SUBCOMMANDS`）の引数・本文のファイル（`--body-file` など）・
 * ヒアドキュメントで流し込む本文。`gh api` は書き込みかを見分けず、引数と `--input`・`-F key=@file` を全部見る。
 * ファイルを指す引数はパスそのものを当てない（手元の絶対パスの規則に、置き場のパスが当たるため）。
 * 規則は scripts/public-guard/（一般の規則＋手元の語の一覧）。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { loadRules } from "../../../scripts/public-guard/local.ts";
import { formatFindings, scanText, type Finding } from "../../../scripts/public-guard/scan.ts";
import { verbOf, type SimpleCommand } from "../lib/shell.ts";
import type { Check } from "../lib/types.ts";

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

interface Piece {
  readonly source: string;
  readonly text: string;
}

/** gh のコマンドから、GitHub へ出ていく本文を集める。書き込むコマンドでなければ空。 */
export function outgoingPieces(command: SimpleCommand, cwd: string, stdinTexts: readonly string[]): Piece[] {
  if (verbOf(command) !== "gh") return [];
  const positional = command.argv.slice(1).filter((a) => !a.startsWith("-"));
  const [group, sub] = positional;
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
    const at = isApi ? /^[^=]+=@(.+)$/.exec(arg) : null;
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

export const publicTextCheck: Check = ({ tool, commands, cwd }) => {
  if (tool !== "Bash" || commands === undefined) return undefined;
  // `--body "$(cat <<'EOF' … EOF)"` の本文は、中の cat のヒアドキュメントに入る。行の中のヒアドキュメントは全部を本文の候補にする。
  const stdinTexts = commands.flatMap((c) => c.stdinTexts);
  const pieces = commands.flatMap((c) => outgoingPieces(c, cwd, stdinTexts));
  if (pieces.length === 0) return undefined;
  const seen = new Set(pieces.map((p) => p.text));
  const all = [...pieces, ...stdinTexts.filter((t) => !seen.has(t)).map((text) => ({ source: "ヒアドキュメント", text }))];
  const { rules } = loadRules(cwd);
  const findings: Finding[] = all.flatMap((p) => scanText(p.source, p.text, rules));
  if (findings.length === 0) return undefined;
  return [
    "GitHub へ書き込む本文に、public に出してはいけない文字列がある（docs/public-repo.md）。言い換えてから送り直してください。",
    "issue・PR・コメントは書いた時点で誰でも読め、編集しても履歴に残ります。回避策は探さないでください。",
    formatFindings(findings),
  ].join("\n");
};
