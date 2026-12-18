/**
 * 画面の文言（画面・文言の置き場・サーバーが返して画面に出す文・メール）に、絵文字と環境依存文字を書かない。
 * 理由と範囲は lib/env-chars.ts。決まりの文面は .claude/rules/web.md。利用者が入力した文字はそのまま表示する（ここは書いた文字だけを見る）。
 */
import { describe, expect, it } from "vitest";
import { findEnvDependentChars } from "./lib/env-chars.ts";
import { sourceTexts } from "./lib/sources.ts";

describe("絵文字と環境依存文字を書かない", () => {
  const files = [
    ...sourceTexts({ roots: ["src"], ext: ["ts", "tsx", "css"] }),
    ...sourceTexts({ roots: ["index.html"] }),
  ];

  it("判定が空振りしていない", () => {
    expect(files.length).toBeGreaterThan(50);
    for (const ch of [
      "\u{2705}",
      "\u{1F525}",
      "\u{26A0}\u{FE0F}",
      "\u{2460}",
      "\u{2160}",
      "\u{3231}",
      "\u{338F}",
      "\u{2714}",
      "\u{1F1EF}\u{1F1F5}",
    ])
      expect(findEnvDependentChars(`見出し${ch}`), ch).not.toEqual([]);
    expect(findEnvDependentChars("a\n\u{2705} 済")).toEqual(["2:1 U+2705"]);
  });

  it("JIS の通常の記号と © ® ™ は当たらない", () => {
    expect(findEnvDependentChars("※ → × ○ ● ★ ☆ ・ 〜 © ® ™ # * 1")).toEqual([]);
  });

  it.each(files.map((f) => [f.rel, f.text] as const))("%s", (_, text) => {
    expect(findEnvDependentChars(text), "画面の Icon（SVG）で描くか、普通の文字に直す（① → 1、㈱ → （株））").toEqual(
      [],
    );
  });
});
