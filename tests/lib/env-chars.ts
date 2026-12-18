/**
 * 画面の文言に書いてはならない文字（絵文字・環境依存文字）を見つける判定。走査は tests/env-chars.test.ts。テスト専用。
 *
 * なぜ書かせないか:
 * - 絵文字は OS・ブラウザで絵柄が変わる（意味や印象まで変わる）。字形を持たないフォントでは □ になる
 * - 色をテーマに合わせられず、行の高さ・幅も周りの文字と揃わない
 * - 丸数字・ローマ数字・組文字・単位記号は Shift_JIS で書き出す CSV・メールで化けるか落ちる
 * - 読み上げでは名前（「白いチェックマーク」など）が読まれる
 * アイコンが要るときは、画面の `Icon`（意味 → SVG の対応表）で描く。
 *
 * 範囲: `\p{Emoji}` は `#`・`*`・数字まで当たるので使わない。`\p{Extended_Pictographic}` を基本に、
 * それに入らない国旗の材料（Regional_Indicator）・絵文字にする合図（U+FE0F）・キーキャップ（U+20E3）・
 * ローマ数字・丸数字・Dingbats（チェックやバツの記号）・組文字と単位記号を足す。
 * 許すもの: `© ® ™`（Extended_Pictographic に入るが表記として使う）と、JIS の通常の記号（※ → × ○ ● ★ ・ 〜。範囲に入らない）。
 * このファイル自身に当たらないよう、範囲は `\u{…}` の書き方だけで書く。
 */
const FORBIDDEN =
  /[\p{Extended_Pictographic}\p{Regional_Indicator}\u{FE0F}\u{20E3}\u{2160}-\u{217F}\u{2460}-\u{24FF}\u{2700}-\u{27BF}\u{3200}-\u{33FF}]/gu;

const ALLOWED = new Set(["\u{00A9}", "\u{00AE}", "\u{2122}"]);

/** 書いてはならない文字を `行:桁 U+XXXX` で返す（無ければ空）。 */
export function findEnvDependentChars(text: string): string[] {
  return text.split("\n").flatMap((line, i) =>
    [...line.matchAll(FORBIDDEN)]
      .filter((m) => !ALLOWED.has(m[0]))
      .map((m) => {
        const code = (m[0].codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0");
        return `${i + 1}:${m.index + 1} U+${code}`;
      }),
  );
}
