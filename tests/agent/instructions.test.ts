/**
 * 指示の置き場（CLAUDE.md・.claude/rules・skills・docs）の形と、互いの参照が切れていないこと。
 */
import { existsSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import { describe, expect, it } from "vitest";
import { parseRule } from "../../.claude/hooks/lib/rules.ts";
import { sourceFiles, trackedTextFiles } from "../lib/sources.ts";
import { frontmatter, read, ROOT, ruleFiles, skillNames } from "./helpers.ts";

const skills = skillNames();
const rules = ruleFiles();
const claudeMd = read("CLAUDE.md");
const skillText = (name: string) => read(`.claude/skills/${name}/SKILL.md`);

describe("skill の形", () => {
  it.each(skills)("%s", (name) => {
    const { fields, body } = frontmatter(skillText(name));
    expect(fields["name"]).toBe(name);
    expect(fields["description"]?.length ?? 0).toBeGreaterThan(0);
    // 人は slash command を打たない運用。止める場所は本文とフックで決める。
    expect(fields["disable-model-invocation"]).toBeUndefined();
    expect(body).toContain("決定はこの台本が持たない");
    // 引数は $ARGUMENTS で受ける（$1 は渡し方で中身が変わる）。
    expect(body).not.toMatch(/\$[0-9]/);
  });

  it("旧形式の置き場（.claude/commands/）へ戻さない", () => {
    expect(existsSync(join(ROOT, ".claude", "commands"))).toBe(false);
  });

  it("本文や CLAUDE.md が名前を出す skill は、すべて在る", () => {
    const texts = [claudeMd, ...skills.map(skillText), ...rules.map((f) => read(`.claude/rules/${f}`))];
    const named = new Set(texts.flatMap((t) => [...t.matchAll(/skill `([\w-]+)`/g)].map((m) => m[1])));
    expect(named.size).toBeGreaterThan(0);
    for (const name of named) expect(skills, `skill \`${name}\``).toContain(name);
  });

  it("着手と PR の台本は、マージを人に渡して止まる", () => {
    expect(skillText("pr")).toMatch(/ここで止まります。<PR の URL> のレビューとマージ/);
    expect(skillText("start")).toContain("skill `pr`");
  });
});

describe("PR を出す前の点検（設計メモの出口の側）", () => {
  const review = () => read(".claude/skills/pr/review.md");

  it("PR の台本が点検の段を持ち、結果を PR 本文の節に書かせる", () => {
    expect(skillText("pr")).toMatch(/## \d\. 新しく足した処理を点検する[\s\S]*review\.md/);
    expect(read(".github/pull_request_template.md")).toContain("## 新しく足した処理");
  });

  it("点検は4つの観点を持ち、サブエージェントに出すのは汎用の置き場に新しい関数が出たときだけ", () => {
    for (const view of ["中身の形", "docs/design/choices.md", "2箇所", "設計メモからずれていないか"]) {
      expect(review()).toContain(view);
    }
    for (const dir of ["src/lib/", "scripts/lib/", ".claude/hooks/lib/"]) {
      expect(review()).toContain(`\`${dir}\``);
      expect(existsSync(join(ROOT, dir))).toBe(true);
    }
    expect(review()).toContain("自分の結論");
  });

  it("字面の重複は jscpd、意味の重複は点検、と分担が書いてある", () => {
    expect(review()).toMatch(/字面[\s\S]*jscpd/);
    expect(read("docs/testing.md")).toMatch(/字面[\s\S]*skill `pr`/);
  });
});

describe("規約（.claude/rules）", () => {
  const files = trackedTextFiles().map((f) => f.rel);

  it.each(rules)("%s の paths: は、在るファイルに当たる", (f) => {
    const rule = parseRule(f.replace(/\.md$/, ""), read(`.claude/rules/${f}`));
    expect(rule.paths.length).toBeGreaterThan(0);
    for (const glob of rule.paths) {
      expect(
        files.some((p) => matchesGlob(p, glob)),
        `${glob} に当たるファイルが無い`,
      ).toBe(true);
    }
  });

  it.each(rules)("%s は CLAUDE.md の「触る場所で出し分けている規約」に名前がある", (f) => {
    const section = claudeMd.split("## 触る場所で出し分けている規約")[1]?.split("\n## ")[0] ?? "";
    expect(section).toContain(`\`${f.replace(/\.md$/, "")}\``);
  });
});

describe("docs と指示書が指す先", () => {
  it("docs/*.md は、すべて docs/README.md の索引にある", () => {
    const index = read("docs/README.md");
    const docs = sourceFiles({ roots: ["docs"], ext: ["md"] })
      .map((rel) => rel.slice("docs/".length))
      .filter((f) => !f.includes("/") && f !== "README.md");
    expect(docs.length).toBeGreaterThan(0);
    for (const f of docs) expect(index, f).toContain(`(${f})`);
  });

  // src/ の寄せ先は「使う最初の段で作る」と決めてあり、まだ無いものを指してよい。
  it("CLAUDE.md・skill・規約が指す道具のファイルは在る", () => {
    const texts = [claudeMd, ...skills.map(skillText), ...rules.map((f) => read(`.claude/rules/${f}`))];
    const paths = texts.flatMap((t) =>
      [...t.matchAll(/`((?:docs|scripts|tests|\.claude|\.codex|\.github)\/[\w./-]+)`/g)].map((m) => m[1] ?? ""),
    );
    expect(paths.length).toBeGreaterThan(5);
    for (const p of paths) expect(existsSync(join(ROOT, p.replace(/\/$/, ""))), p).toBe(true);
  });
});
