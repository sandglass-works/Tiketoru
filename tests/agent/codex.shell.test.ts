/**
 * Codex の形の入力を変換スクリプト（.codex/hooks/claude-hooks.sh）に流し、Claude Code と同じフックが効くことを確かめる。
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CHILD_TIMEOUT_MS, childEnv } from "../lib/child-env.ts";
import { hookOutput, ROOT } from "./helpers.ts";

describe("変換スクリプト（.codex/hooks/claude-hooks.sh）に Codex の形の入力を流す", () => {
  const run = (input: unknown, event = "PreToolUse") => {
    const r = spawnSync("bash", [join(ROOT, ".codex", "hooks", "claude-hooks.sh"), event], {
      input: JSON.stringify({ hook_event_name: event, cwd: ROOT, ...(input as object) }),
      encoding: "utf8",
      cwd: ROOT,
      env: childEnv(),
      timeout: CHILD_TIMEOUT_MS,
    });
    expect(r.status).toBe(0);
    return r.stdout === "" ? undefined : hookOutput(r.stdout).hookSpecificOutput;
  };
  const patch = (file: string) => ({
    tool_name: "apply_patch",
    tool_input: { command: `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch\n` },
  });

  it("シェルのマージを止める", () => {
    expect(run({ tool_name: "Bash", tool_input: { command: "gh pr merge 1" } })?.permissionDecision).toBe("deny");
  });

  it("本体のクローンでのブランチの切り替えを止め、worktree の中では通す", () => {
    const main = mkdtempSync(join(tmpdir(), "codex-switch-"));
    mkdirSync(join(main, ".git"));
    mkdirSync(join(main, "wt"));
    writeFileSync(join(main, "wt", ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`);
    const bash = (command: string) => run({ tool_name: "Bash", tool_input: { command } })?.permissionDecision;
    expect(bash(`cd ${main} && git switch -c feat/1-x`)).toBe("deny");
    expect(bash(`cd ${join(main, "wt")} && git switch -c feat/1-x`)).toBeUndefined();
  });

  it("シェルで秘密のファイルを読むのを止める", () => {
    expect(run({ tool_name: "Bash", tool_input: { command: "grep KEY .dev.vars" } })?.permissionDecision).toBe("deny");
  });

  it("パッチで .env を書くのを止める", () => {
    expect(run(patch(".env"))?.permissionDecision).toBe("deny");
  });

  it("パッチで規約の paths に当たるファイルを書くと、規約を載せる", () => {
    expect(run(patch(".github/workflows/x.yml"))?.additionalContext).toContain(".claude/rules/workflows.md");
  });

  it("ふつうのコマンドには何も返さない", () => {
    expect(run({ tool_name: "Bash", tool_input: { command: "git status" }, session_id: "" })).toBeUndefined();
  });

  it("Stop で止めた後の続きには何もしない", () => {
    expect(run({ stop_hook_active: true, last_assistant_message: "x" }, "Stop")).toBeUndefined();
  });
});
