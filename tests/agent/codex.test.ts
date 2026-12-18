/**
 * Codex に、Claude Code と同じ指示・skill・権限・フックが写さずに効いていること。
 * 真実源は CLAUDE.md と .claude/。Codex へはリンク・規則の写し・変換スクリプトで渡す（.codex/config.toml の冒頭）。
 */
import { lstatSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { read, ROOT, ruleFiles, settings, skillNames } from "./helpers.ts";

const permissions = settings().permissions;

/** Codex の前方一致の規則で書けないもの。フックか、人の判断に任せる。 */
const NOT_MIRRORED: Record<string, string> = {
  "Bash(gh api repos/:owner/:repo/pulls/*/merge *)": "途中に番号が入る。フック（checks/merge.ts）が止める",
  "Bash(gh issue comment * --delete-last*)": "途中に番号が入る。消したコメントは GitHub の履歴に残る",
  "Bash(gh pr comment * --delete-last*)": "途中に番号が入る。消したコメントは GitHub の履歴に残る",
  "Bash(HUSKY=0 *)": "環境変数の代入は Codex の規則の語にならない。フック（checks/hook-bypass.ts）が止める",
};

interface CodexRule {
  readonly pattern: string[];
  readonly decision: string;
}

const codexRules: CodexRule[] = [
  ...read(".codex/rules/claude-permissions.rules").matchAll(/prefix_rule\(pattern = \[([^\]]*)\], decision = "(\w+)"/g),
].map((m) => ({ pattern: [...(m[1] ?? "").matchAll(/"([^"]*)"/g)].map((w) => w[1] ?? ""), decision: m[2] ?? "" }));

const mirrored = (["deny", "ask"] as const).flatMap((kind) =>
  permissions[kind]
    .filter((r) => r.startsWith("Bash(") && !(r in NOT_MIRRORED))
    .map((rule) => ({
      rule,
      kind,
      words: rule
        .replace(/^Bash\(/, "")
        .replace(/ \*\)$/, "")
        .split(" "),
    })),
);

describe("settings.json の Bash の deny / ask と .codex/rules の突き合わせ", () => {
  it("写したものがある（空振りしていない）", () => {
    expect(mirrored.length).toBeGreaterThan(5);
    expect(codexRules.length).toBe(mirrored.length);
  });

  it.each(mirrored.map((m) => [m.rule, m] as const))("%s が写してある", (_, m) => {
    const decision = m.kind === "deny" ? "forbidden" : "prompt";
    expect(codexRules).toContainEqual({ pattern: m.words, decision });
  });

  it("写していないものは、表の理由の通り settings.json にある", () => {
    for (const rule of Object.keys(NOT_MIRRORED)) expect([...permissions.deny, ...permissions.ask]).toContain(rule);
  });
});

describe("リンクと hooks.json", () => {
  it.each([
    ["AGENTS.md", "CLAUDE.md"],
    [".agents/skills", "../.claude/skills"],
  ])("%s → %s", (link, target) => {
    expect(lstatSync(join(ROOT, link)).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(ROOT, link))).toBe(target);
  });

  it("hooks.json は、各イベントで変換スクリプトを呼ぶだけ（宣言を変えると Codex で信頼のやり直しになる）", () => {
    const hooks = (
      JSON.parse(read(".codex/hooks.json")) as { hooks: Record<string, { hooks: { command: string }[] }[]> }
    ).hooks;
    expect(Object.keys(hooks).sort()).toEqual(["PostToolUse", "PreToolUse", "Stop"]);
    for (const [event, entries] of Object.entries(hooks)) {
      for (const e of entries) for (const h of e.hooks) expect(h.command).toContain(`claude-hooks.sh" ${event}`);
    }
  });
});

describe("Claude Code だけの道具名の読み替え", () => {
  /** 指示書・skill・規約に書いたら、.codex/config.toml に読み替えが要る道具名。 */
  const CLAUDE_ONLY = ["EnterWorktree", "ExitWorktree", "Agent", "Explore", "run_in_background", "AskUserQuestion"];
  const config = read(".codex/config.toml");
  const texts = [
    read("CLAUDE.md"),
    ...skillNames().map((s) => read(`.claude/skills/${s}/SKILL.md`)),
    ...ruleFiles().map((f) => read(`.claude/rules/${f}`)),
  ].join("\n");

  it.each(CLAUDE_ONLY)("%s を書いたら読み替えがある", (name) => {
    if (new RegExp(`\`${name}\``).test(texts)) expect(config).toContain(`\`${name}\``);
  });
});

describe("sandbox の中の Codex にブラウザを起動させない", () => {
  /** 依頼の先頭に付ける文の真実源は skill `delegate` の text のブロック。読み替えにも同じ文を置く（毎ターン読まれるため）。 */
  const sentence = /```text\n(.+)\n```/.exec(read(".claude/skills/delegate/SKILL.md"))?.[1];

  it("skill delegate に依頼の先頭に付ける文がある", () => {
    expect(sentence).toContain("別のブラウザで試さず");
    expect(sentence).toContain("ブラウザ確認: 未実施");
  });

  it(".codex/config.toml の読み替えに同じ文がある", () => {
    if (sentence === undefined) throw new Error("skill delegate に text のブロックが無い");
    expect(read(".codex/config.toml")).toContain(sentence);
  });
});
