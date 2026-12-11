/**
 * 毎ターン（または触るたび）載る指示の字数の上限。上限は「棚卸しせよ」の合図（overBudgetMessage）。
 *
 * 指示書は全セッションの全ターンで読み直されるので、1行足すと残りのターンぶん課金される。
 * 規約は増える一方で減らす動機が働かないため、上限を機械で見張る。空きができたら下げる。
 */
import { describe, expect, it } from "vitest";
import { frontmatter, overBudgetMessage, read, ruleFiles, skillNames } from "./helpers.ts";

export const LIMITS = {
  /** 毎ターン載る。 */
  claudeMd: 3000,
  /** 触ったパスに当たると載る。 */
  rule: 1200,
  /** skill 1本の description。全 skill ぶんが毎ターン載る。 */
  description: 150,
  /** 全 skill の description の合計。 */
  descriptions: 500,
  /** skill の本文（使うときだけ載る）。 */
  skillBody: 2500,
};

const chars = (s: string) => [...s].length;

function within(what: string, text: string, limit: number) {
  const n = chars(text);
  expect(n <= limit, overBudgetMessage(what, n, limit)).toBe(true);
}

const skills = skillNames();
const rules = ruleFiles();

describe("字数の上限", () => {
  it("CLAUDE.md", () => within("CLAUDE.md", read("CLAUDE.md"), LIMITS.claudeMd));

  it.each(rules)(".claude/rules/%s", (f) => within(`.claude/rules/${f}`, read(`.claude/rules/${f}`), LIMITS.rule));

  it.each(skills)("skill %s", (name) => {
    const { fields, body } = frontmatter(read(`.claude/skills/${name}/SKILL.md`));
    within(`skill ${name} の description`, fields["description"] ?? "", LIMITS.description);
    within(`skill ${name} の本文`, body, LIMITS.skillBody);
  });

  it("全 skill の description の合計", () => {
    const all = skills
      .map((name) => frontmatter(read(`.claude/skills/${name}/SKILL.md`)).fields["description"] ?? "")
      .join("");
    within("全 skill の description の合計", all, LIMITS.descriptions);
  });

  it("上限を1字下げると、棚卸しを促す文で落ちる（空振りしていない）", () => {
    const n = chars(read("CLAUDE.md"));
    expect(() => within("CLAUDE.md", read("CLAUDE.md"), n - 1)).toThrow(/棚卸し/);
    expect(n).toBeGreaterThan(1000);
  });
});
