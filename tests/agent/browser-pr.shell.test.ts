import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fixture, git, SLOW } from "../../scripts/worktree/fixture.ts";
import { runHook } from "./helpers.ts";

it("画面の差分を持つ PR だけにテンプレートの確認欄を1回表示する", SLOW, () => {
  const { main } = fixture();
  mkdirSync(join(main, ".github"));
  const section = "## 押して確かめたこと\n\n押した操作と結果を書いてください。";
  writeFileSync(join(main, ".github/pull_request_template.md"), section + "\n\n## 他の欄\n");
  mkdirSync(join(main, "src/web"), { recursive: true });
  writeFileSync(join(main, "src/web/view.tsx"), "original");
  git(main, "add", ".");
  git(main, "commit", "-qm", "土台");
  git(main, "push", "-q", "origin", "main");
  const check = (command: string, session_id?: string) =>
    runHook({ tool_name: "Bash", tool_input: { command }, cwd: main, session_id }).stdout;
  expect(check("gh pr create --title test")).not.toContain("押して確かめたこと");
  writeFileSync(join(main, "src/web/view.tsx"), "x");
  git(main, "add", ".");
  git(main, "commit", "-qm", "画面");
  const session = "ui-pr-" + Date.now();
  const output = check("gh pr create --title test", session);
  expect(JSON.parse(output).hookSpecificOutput).toEqual({ hookEventName: "PreToolUse", additionalContext: section });
  expect(check("gh pr create --title test", session)).toBe("");
  writeFileSync(join(main, "body.md"), "- 押した操作：席を選んだ");
  expect(check("gh pr create --body-file body.md")).toBe("");
  expect(check("rg 'gh pr create' .")).toBe("");
});
