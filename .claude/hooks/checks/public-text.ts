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
import { loadRules } from "../../../scripts/public-guard/local.ts";
import { formatFindings, scanText, type Finding } from "../../../scripts/public-guard/scan.ts";
import { outgoingPieces } from "../lib/gh.ts";
import type { Check } from "../lib/types.ts";

export const publicTextCheck: Check = ({ tool, commands, cwd }) => {
  if (tool !== "Bash" || commands === undefined) return undefined;
  // `--body "$(cat <<'EOF' … EOF)"` の本文は、中の cat のヒアドキュメントに入る。行の中のヒアドキュメントは全部を本文の候補にする。
  const stdinTexts = commands.flatMap((c) => c.stdinTexts);
  const pieces = commands.flatMap((c) => outgoingPieces(c, c.cwd ?? cwd, stdinTexts));
  if (pieces.length === 0) return undefined;
  const seen = new Set(pieces.map((p) => p.text));
  const all = [
    ...pieces,
    ...stdinTexts.filter((t) => !seen.has(t)).map((text) => ({ source: "ヒアドキュメント", text })),
  ];
  const { rules } = loadRules(cwd);
  const findings: Finding[] = all.flatMap((p) => scanText(p.source, p.text, rules));
  if (findings.length === 0) return undefined;
  return [
    "GitHub へ書き込む本文に、public に出してはいけない文字列がある（docs/public-repo.md）。言い換えてから送り直してください。",
    "issue・PR・コメントは書いた時点で誰でも読め、編集しても履歴に残ります。回避策は探さないでください。",
    formatFindings(findings),
  ].join("\n");
};
