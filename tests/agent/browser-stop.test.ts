import { mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { onEvent } from "../../.claude/hooks/browser-stop.ts";
import { profileOf } from "../../scripts/browser/config.ts";
import * as processes from "../../scripts/browser/processes.ts";
import * as git from "../../scripts/worktree/git.ts";

it("自分のブラウザの直近の操作は待ち、古いブラウザと dev だけを1回知らせる", () => {
  const root = mkdtempSync(join(tmpdir(), "browser-stop-"));
  const session = "stop-test-" + Date.now();
  const event = { cwd: root, session_id: session, hook_event_name: "Stop" };
  try {
    mkdirSync(join(root, ".git"));
    mkdirSync(profileOf(root), { recursive: true });
    const parent = process.ppid;
    const rows = processes.processRows(
      [
        `${parent} 1 01:00:00 /bin/claude`,
        `900001 ${parent} 30:00 /bin/chrome-headless-shell --user-data-dir=${profileOf(root)}`,
        `900002 ${parent} 11:00 node dev`,
      ].join("\n"),
    );
    vi.spyOn(processes, "processes").mockReturnValue(rows);
    vi.spyOn(git, "mainRootOf").mockReturnValue(root);
    const listeners = vi.spyOn(git, "listeners").mockReturnValue([]);
    vi.spyOn(git, "cwdOf").mockReturnValue(root);
    onEvent({ ...event, hook_event_name: "PostToolUse", tool_name: "mcp__playwright__browser_evaluate" });
    expect(onEvent(event)).toBeUndefined();
    utimesSync(join(root, "scratch/playwright/activity", session), new Date(0), new Date(0));
    expect(onEvent({ ...event, stop_hook_active: true })).toBeUndefined();
    listeners.mockReturnValue([900002]);
    const reason = onEvent(event);
    expect(reason).toContain("browser_close");
    expect(reason).toContain("dev:stop");
    expect(onEvent(event)).toBeUndefined();
  } finally {
    vi.restoreAllMocks();
    for (const kind of ["browser-open", "dev-open"])
      rmSync(join(tmpdir(), `claude-rule-${session}-${kind}`), { force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
