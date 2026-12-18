/**
 * PreToolUse のフックを、settings.json と同じ入口（run.sh → pre-tool-use.ts）で子プロセスとして流して確かめる。
 * 判定そのものの表（MUST_DENY / MUST_ALLOW）は hooks.test.ts。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hookOutput, ROOT, runHook } from "./helpers.ts";

describe("入口（run.sh → pre-tool-use.ts）", () => {
  const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command }, cwd: ROOT });

  it("止めるときは deny だけを返す", () => {
    const { stdout, status } = runHook(bash("gh pr merge 12"));
    expect(status).toBe(0);
    const out = hookOutput(stdout);
    expect(out.hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput?.permissionDecisionReason).toMatch(/人/);
  });

  it("止めないときは何も返さない（allow を返さない）", () => {
    expect(runHook(bash("git status"))).toEqual({ stdout: "", status: 0 });
  });

  it.each([
    ["JSON でない", "not json"],
    ["空", ""],
    ["道具名が無い", { tool_input: {} }],
    ["引用符が閉じていない", bash('echo "x')],
  ])("壊れた入力（%s）は何も出さずに exit 0", (_, input) => {
    expect(runHook(input)).toEqual({ stdout: "", status: 0 });
  });

  it("Write で規約の paths に当たると、その規約を載せる（許可は返さない）", () => {
    const { stdout } = runHook({
      tool_name: "Write",
      tool_input: { file_path: `${ROOT}/.github/workflows/x.yml` },
      cwd: ROOT,
    });
    const out = hookOutput(stdout).hookSpecificOutput;
    expect(out?.additionalContext).toContain(".claude/rules/workflows.md");
    expect(out?.permissionDecision).toBeUndefined();
  });

  it("メモリへ書くときは置き場の確かめを載せる（許可は返さない）", () => {
    const file = `${tmpdir()}/u/.claude/projects/-r/memory/a.md`;
    const out = hookOutput(runHook({ tool_name: "Write", tool_input: { file_path: file }, cwd: ROOT }).stdout);
    expect(out.hookSpecificOutput?.additionalContext).toContain("置き場を確かめる");
    expect(out.hookSpecificOutput?.permissionDecision).toBeUndefined();
  });

  it("当たらないパスでは黙る", () => {
    expect(runHook({ tool_name: "Write", tool_input: { file_path: `${ROOT}/README.md` }, cwd: ROOT }).stdout).toBe("");
  });

  it("Bash のヒアドキュメントで書くときも、cd の先の相対パスでも載せる", () => {
    const root = mkdtempSync(join(tmpdir(), "hook-rules-"));
    try {
      mkdirSync(join(root, ".git"));
      mkdirSync(join(root, ".claude", "rules"), { recursive: true });
      writeFileSync(join(root, ".claude", "rules", "sample.md"), '---\npaths:\n  - "ui/**"\n---\n画面の規約');
      for (const command of [`cat > ui/page.tsx <<'EOF'\nx\nEOF`, `cd "${root}/ui" && sed -i '' s/a/b/ page.tsx`]) {
        const { stdout } = runHook({ ...bash(command), cwd: root });
        expect(stdout).toContain("画面の規約");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("Bash で規約の paths に当たると、セッションで1回だけ載せる", () => {
    const session = `test-${process.pid}-${Date.now()}`;
    const input = { ...bash("sed -n 1,5p .github/workflows/ci.yml"), session_id: session };
    try {
      expect(hookOutput(runHook(input).stdout).hookSpecificOutput?.additionalContext).toContain("workflows.md");
      expect(runHook(input).stdout).toBe("");
    } finally {
      rmSync(join(tmpdir(), `claude-rule-${session}-workflows`), { force: true });
    }
  });
});
