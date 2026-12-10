/**
 * コミットされうるファイル全部に、public に出してはいけない文字列が無いこと（docs/public-repo.md）。
 *
 * 規則は scripts/public-guard/。手元の語の一覧（gitignore 済み）があるマシンではそれも上乗せし、
 * 無いところ（CI）では一般の規則だけで見る。除外のリストは持たない。見本を持つテストは字面を割って書く。
 */
import { describe, expect, it } from "vitest";
import { loadRules } from "../scripts/public-guard/local.ts";
import { formatFindings, scanText } from "../scripts/public-guard/scan.ts";
import { REPO_ROOT, trackedTextFiles } from "./lib/sources.ts";

describe("public に出してはいけない文字列をコミットしない", () => {
  const files = trackedTextFiles();
  const { rules } = loadRules(REPO_ROOT);

  it("走査が空振りしていない", () => {
    expect(files.length).toBeGreaterThan(15);
    expect(files.map((f) => f.rel)).toContain("CLAUDE.md");
  });

  it("コード・設定・ドキュメントに見つからない", () => {
    const findings = files.flatMap(({ rel, text }) => scanText(rel, text, rules));
    expect(findings, `書き方を変える（docs/public-repo.md）。\n${formatFindings(findings)}`).toEqual([]);
  });
});
