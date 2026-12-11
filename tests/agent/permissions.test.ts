/**
 * .claude/settings.json の許可ルールの形と、エージェントの手元の設定を追跡しないこと。
 */
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { CHILD_TIMEOUT_MS, childEnv } from "../lib/child-env.ts";
import { ROOT, settings } from "./helpers.ts";

const { allow, deny, ask } = settings().permissions;
const bash = (rules: string[]) => rules.filter((r) => r.startsWith("Bash("));

describe("許可ルール", () => {
  it.each(bash([...allow, ...deny, ...ask]))("%s は `Bash(<前方> *)` の形", (rule) => {
    // `:*` は古い書き方。完全一致は引数が1つ違うだけで外れ、毎日の操作が自動許可の判定に回る。
    expect(rule).not.toContain(":*");
    expect(rule).toMatch(/^Bash\(\S.* \*[^)]*\)$/);
  });

  it.each(bash(allow))("allow の %s は取り消せない操作を含まない", (rule) => {
    expect(rule).not.toMatch(/merge|delete|deploy|secret|token|push|--force|reset|\brm\b/);
    // gh api は丸ごと許さない（特定の口だけ）。
    if (rule.startsWith("Bash(gh api")) expect(rule).toMatch(/^Bash\(gh api repos\/:owner\/:repo\/\S+ \*\)$/);
  });

  it("deny / ask と同じものを allow に置かない", () => {
    for (const rule of allow) {
      expect(deny, rule).not.toContain(rule);
      expect(ask, rule).not.toContain(rule);
    }
  });

  it("フックが壊れたとき用に、秘密のファイル・マージ・トークンの取り出しを deny に名前で持つ", () => {
    for (const rule of ["Read(./.env)", "Read(./.dev.vars)", "Bash(gh pr merge *)", "Bash(gh auth token *)"]) {
      expect(deny).toContain(rule);
    }
  });
});

describe("エージェントの手元の設定", () => {
  it(".claude/settings.local.json はリポジトリの .gitignore で外れている", () => {
    const out = execFileSync("git", ["check-ignore", "-v", ".claude/settings.local.json"], {
      cwd: ROOT,
      encoding: "utf8",
      env: childEnv(),
      timeout: CHILD_TIMEOUT_MS,
    });
    expect(out).toMatch(/^\.gitignore:\d+:/);
  });
});
