/**
 * TODO・残課題はリポジトリに書かず issue にする（CLAUDE.md の「進め方」）。
 * 先送りを書くなら、同じ行に issue 番号（`#12`）を添えて issue から辿れるようにする。番号の無い先送りをここで落とす。
 *
 * 見るのは目印（`TODO:` など）と、docs で先送りに使ってきた言い回し（「実装の段で」「〜の段で決める」）。
 * 「TODO・残課題は issue にする」のような決まりの文は、目印の形（後ろに `:` か括弧）でないので当たらない。
 */
import { describe, expect, it } from "vitest";
import { trackedTextFiles } from "./lib/sources.ts";

const DEFERRAL = /\b(?:TODO|FIXME|XXX|HACK)\b\s*[:：(（]|実装の段で|段で(?:決める|書く)|後で決める/;
const ISSUE_REF = /#\d+/;

/** 番号の無い先送りを `相対パス:行（当たった語）` で返す。 */
export function unlinkedDeferrals(files: readonly { rel: string; text: string }[]): string[] {
  return files.flatMap(({ rel, text }) =>
    text.split("\n").flatMap((line, i) => {
      const hit = DEFERRAL.exec(line);
      return hit !== null && !ISSUE_REF.test(line) ? [`${rel}:${i + 1}（${hit[0]}）`] : [];
    }),
  );
}

describe("番号の無い先送りを書かない", () => {
  // テストは見本として目印を書くので外す（このファイル自身も含む）。
  const files = trackedTextFiles().filter(({ rel }) => !/\.test\.tsx?$/.test(rel));

  it("走査が空振りしていない", () => {
    expect(files.length).toBeGreaterThan(80);
    expect(
      unlinkedDeferrals([
        { rel: "a.ts", text: "ok\n// TODO: あとで直す\n// FIXME(誰か) x" },
        { rel: "b.md", text: "詳しくは実装の段で決める。\n| E2E | まだ無い（画面ができた段で決める） |" },
      ]),
    ).toEqual(["a.ts:2（TODO:）", "a.ts:3（FIXME(）", "b.md:1（実装の段で）", "b.md:2（段で決める）"]);
    expect(
      unlinkedDeferrals([
        { rel: "a.ts", text: "// TODO: 期限の扱い（#12）" },
        { rel: "b.md", text: "詳しくは実装の段で決める（#36）。\nTODO・残課題はコードや docs に書かず issue にする。" },
      ]),
    ).toEqual([]);
  });

  it("先送りには issue 番号が添えてある", () => {
    expect(unlinkedDeferrals(files), "issue を起票し、同じ行に番号（#12）を添える。要らない先送りなら消す").toEqual([]);
  });
});
