import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compareSettings, lookup, normalizeRuleset, readExpectations, type Snapshot } from "./compare.ts";

const RULESET = {
  id: 1,
  name: "main",
  target: "branch",
  enforcement: "active",
  bypass_actors: [],
  conditions: { ref_name: { include: ["refs/heads/main"], exclude: [] } },
  rules: [
    { type: "deletion" },
    { type: "required_status_checks", parameters: { strict_required_status_checks_policy: false } },
  ],
};

const snapshot = (): Snapshot => ({
  repo: { allow_squash_merge: true, security_and_analysis: { secret_scanning: { status: "enabled" } } },
  security: { vulnerability_alerts: true },
  actions: { permissions: { enabled: true } },
  rulesets: { main: normalizeRuleset(RULESET).ruleset },
});

const DOC = [
  "| マージ方式 | `repo.allow_squash_merge: true` |",
  "| 警告 | `security.vulnerability_alerts: true`・`repo.security_and_analysis.secret_scanning.status: \"enabled\"` |",
  "| 削除 | `rulesets.main.rules.deletion: {}` |",
  "| strict | `rulesets.main.rules.required_status_checks.strict_required_status_checks_policy: false` |",
  "ほかの `pnpm gate` や `a: b` は読まない",
].join("\n");

describe("GitHub の設定の照合", () => {
  it("文書の `キー: 値` を行番号つきで読み、照合の入口でない backtick は読まない", () => {
    expect(readExpectations(DOC)).toEqual([
      { key: "repo.allow_squash_merge", value: true, line: 1 },
      { key: "security.vulnerability_alerts", value: true, line: 2 },
      { key: "repo.security_and_analysis.secret_scanning.status", value: "enabled", line: 2 },
      { key: "rulesets.main.rules.deletion", value: {}, line: 3 },
      { key: "rulesets.main.rules.required_status_checks.strict_required_status_checks_policy", value: false, line: 4 },
    ]);
  });

  it("JSON として読めない値と、同じキーの2回目は例外にする", () => {
    expect(() => readExpectations("`repo.visibility: public`")).toThrow("JSON として読めない");
    expect(() => readExpectations("`repo.a: 1`\n`repo.a: 1`")).toThrow("2行目: repo.a を2回書いている");
  });

  it("ruleset はルールの種類で引ける形にする", () => {
    const { name, ruleset } = normalizeRuleset(RULESET);
    expect(name).toBe("main");
    expect(lookup(ruleset.rules, "deletion")).toEqual({});
    expect(() => normalizeRuleset({ name: "x" })).toThrow("ruleset の形");
  });

  it("一致すれば問題なし", () => {
    expect(compareSettings(readExpectations(DOC), snapshot())).toEqual({ problems: [], compared: 5 });
  });

  it("食い違い・API に無いキー・記録漏れの ruleset とルールを落とす", () => {
    const actual = snapshot();
    const main = normalizeRuleset({ ...RULESET, rules: [...RULESET.rules, { type: "merge_queue", parameters: {} }] });
    const other = normalizeRuleset({ ...RULESET, name: "release" });
    const drifted: Snapshot = {
      ...actual,
      repo: { ...(actual.repo as object), allow_squash_merge: false },
      rulesets: { main: main.ruleset, release: other.ruleset },
    };
    const doc = `${DOC}\n\`repo.allow_merge_comit: false\``;
    expect(compareSettings(readExpectations(doc), drifted).problems).toEqual([
      "1行目 repo.allow_squash_merge: 文書 true ／ GitHub false",
      "6行目 repo.allow_merge_comit: API の値に無い（キーの打ち間違いか、API の形が変わった）",
      "ruleset main のルール merge_queue が文書に無い",
      "ruleset release が文書に無い（画面で足したなら表に書く。要らないなら消す）",
    ]);
  });

  it("docs/github-settings.md が読め、照合の入口を全部使っている", () => {
    const keys = readExpectations(readFileSync(new URL("../../docs/github-settings.md", import.meta.url), "utf8")).map(
      (e) => e.key.split(".")[0],
    );
    expect(new Set(keys)).toEqual(new Set(["repo", "security", "actions", "rulesets"]));
  });
});
