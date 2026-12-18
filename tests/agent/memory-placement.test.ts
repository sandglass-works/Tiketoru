/**
 * メモリへ書く直前に置き場の確かめを載せる判定（.claude/hooks/memory-placement.ts）。止めないので、見るのは「載る／黙る」だけ。
 * 入口（run.sh → pre-tool-use.ts）で許可を返さないことは hooks.shell.test.ts、Write 系と Bash への登録は hooks.test.ts。
 */
import { describe, expect, it } from "vitest";
import { memoryPlacement, MEMORY_PLACEMENT } from "../../.claude/hooks/memory-placement.ts";
import { commandsOf } from "../../.claude/hooks/lib/shell.ts";

const MEMORY = "/tmp/u/.claude/projects/-tmp-u-dev-app/memory";

const bash = (command: string) => memoryPlacement("Bash", { command }, commandsOf(command, "/tmp/u"));
const tool = (name: string, input: Record<string, unknown>) => memoryPlacement(name, input, undefined);

describe("メモリの置き場の確かめ", () => {
  it.each([
    ["Write", { file_path: `${MEMORY}/feedback-style.md`, content: "x" }],
    ["Edit", { file_path: `${MEMORY}/MEMORY.md`, old_string: "a", new_string: "b" }],
    ["MultiEdit", { file_path: `${MEMORY}/MEMORY.md`, edits: [] }],
  ])("%s でメモリへ書くと載せる", (name, input) => {
    expect(tool(name, input)).toBe(MEMORY_PLACEMENT);
  });

  it.each([
    `cat >> ${MEMORY}/MEMORY.md <<'EOF'\n- x\nEOF`,
    `printf '%s\\n' x | tee -a ~/.claude/projects/-r/memory/a.md`,
    `sed -i '' 's/a/b/' ~/.claude/projects/-r/memory/a.md`,
    `cp notes.md ${MEMORY}/notes.md`,
    `cd /tmp && echo x > "${MEMORY}/a.md"`,
  ])("Bash の書き込みでも載せる: %s", (command) => {
    expect(bash(command)).toBe(MEMORY_PLACEMENT);
  });

  it.each([
    `cat ${MEMORY}/MEMORY.md`,
    `ls ~/.claude/projects/-r/memory/`,
    `rm ${MEMORY}/old.md`,
    `sed -n 1,5p ${MEMORY}/a.md`,
    `grep -n x ${MEMORY}/a.md > /tmp/out.txt`,
    "echo hi > /tmp/x",
    `gh issue comment 1 --body "メモリは ${MEMORY}/a.md にある"`,
  ])("読む・消す・メモリの外への書き込みでは黙る: %s", (command) => {
    expect(bash(command)).toBeUndefined();
  });

  it.each([
    ["Write", { file_path: "/tmp/u/dev/app/CLAUDE.md" }],
    ["Write", { file_path: "/tmp/u/dev/app/docs/memory/notes.md" }],
    ["Write", { file_path: "/tmp/u/.claude/projects/-r/session.jsonl" }],
    ["Read", { file_path: `${MEMORY}/MEMORY.md` }],
  ])("%s がメモリへの書き込みでなければ黙る", (name, input) => {
    expect(tool(name, input)).toBeUndefined();
  });

  it("文は全員に効くことをリポジトリへ移し、その対応でしか使わないことを書かせない", () => {
    expect(MEMORY_PLACEMENT).toContain("リポジトリへ書く");
    expect(MEMORY_PLACEMENT).toContain("その対応でしか使わないこと");
  });
});
