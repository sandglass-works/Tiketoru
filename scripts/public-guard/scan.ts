/**
 * 本文を規則に当て、見つかったものを「どこの・何の規則か」で返す。
 *
 * 見つかった文字列は伏せて返す（先頭の2文字と長さだけ）。報告がエージェントの記録や CI のログに残っても、
 * そこから語や鍵が読めないようにするため。
 */
import type { Rule } from "./rules.ts";

export interface Finding {
  /** 本文の出どころ（ファイルのパス・「コミットメッセージ」・「PR の本文」など）。 */
  readonly source: string;
  /** 1始まりの行番号。 */
  readonly line: number;
  readonly rule: string;
  /** 伏せた抜き出し。 */
  readonly masked: string;
}

export function mask(match: string): string {
  const chars = [...match];
  return chars.length <= 2 ? "*".repeat(chars.length) : `${chars.slice(0, 2).join("")}…（${chars.length}文字）`;
}

/** 文字の位置を1始まりの行番号にする。 */
export function lineOf(text: string, index: number): number {
  return text.slice(0, index).split("\n").length;
}

/** `lineOffset` は本文の1行目が出どころの何行目か（差分の追加行を、ファイルの行番号で報告するため）。 */
export function scanText(source: string, text: string, rules: readonly Rule[], lineOffset = 1): Finding[] {
  return rules.flatMap((rule) =>
    rule.find(text).map((hit) => ({
      source,
      line: lineOf(text, hit.index) + lineOffset - 1,
      rule: rule.name,
      masked: mask(hit.match),
    })),
  );
}

export function formatFindings(findings: readonly Finding[]): string {
  return findings.map((f) => `- ${f.source}:${f.line}（${f.rule}）: ${f.masked}`).join("\n");
}
