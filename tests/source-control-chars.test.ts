/**
 * コミットされうるファイルに生の制御文字を入れない。
 * NUL などが混ざると grep・ripgrep がファイルをバイナリと見なして中身を出さず、そのファイルが検索から丸ごと消える。
 * 書きたいときはエスケープ（`\0`・`\u001b`）で書く。実行時の文字列は変わらない。
 */
import { describe, expect, it } from "vitest";
import { trackedTextFiles } from "./lib/sources.ts";

/** 許すのは改行・復帰・タブだけ。この正規表現自体もエスケープで書く。 */
// eslint-disable-next-line no-control-regex -- 制御文字を探すための正規表現そのもの（エスケープで書いてある）
const RAW_CONTROL_CHAR = /[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** 生の制御文字を `相対パス:行（U+XXXX）` で返す。NUL を含むファイルは trackedTextFiles がバイナリとして落とす。 */
export function rawControlChars(files: readonly { rel: string; text: string }[]): string[] {
  return files.flatMap(({ rel, text }) =>
    [...text.matchAll(RAW_CONTROL_CHAR)].map((m) => {
      const line = text.slice(0, m.index).split("\n").length;
      const code = m[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0");
      return `${rel}:${line}（U+${code}）`;
    }),
  );
}

describe("生の制御文字を入れない", () => {
  const files = trackedTextFiles();

  it("走査が空振りしていない", () => {
    expect(files.length).toBeGreaterThan(80);
    expect(rawControlChars([{ rel: "a.ts", text: "ok\n\u001b[0m\tx\r\n\u0007" }])).toEqual([
      "a.ts:2（U+001B）",
      "a.ts:3（U+0007）",
    ]);
    expect(rawControlChars([{ rel: "a.ts", text: 'const esc = "\\u001b";\n\tindent\r\n' }])).toEqual([]);
  });

  it("コミットされうるファイルに生の制御文字が無い", () => {
    expect(rawControlChars(files), "エスケープ表記（例: \\u001b）に直す").toEqual([]);
  });
});
