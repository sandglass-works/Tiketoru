import { readFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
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

function turn() {
  const root = mkdtempSync(join(tmpdir(), "save-check-"));
  mkdirSync(join(root, ".git"));
  const event = { cwd: root, session_id: "check", hook_event_name: "Stop" };
  const origin = "http://localhost:5173";
  const post = (name: string, text: string, element?: string, path = "/performances/demo/seats") =>
    onEvent({
      ...event,
      hook_event_name: "PostToolUse",
      tool_name: "mcp__playwright__browser_" + name,
      tool_input: { element },
      tool_response: { content: [{ type: "text", text: "### Page\n- Page URL: " + origin + path + "\n" + text }] },
    });
  return { root, event, post, stop: () => onEvent(event) };
}

it.each(["キャンセル", "ログイン", "席を選び直す"])("購入画面で%sだけなら停止後も1回だけ案内する", (button) => {
  const t = turn();
  try {
    vi.spyOn(processes, "processes").mockReturnValue([]);
    t.post("click", "", button);
    t.post("close", "");
    expect(onEvent({ ...t.event, session_id: "different" })).toBeUndefined();
    expect(t.stop()).toMatch(/保存.*確定.*pnpm dev:stop/);
    expect(t.stop()).toBeUndefined();
    t.post("click", "", button);
    expect(onEvent({ ...t.event, stop_hook_active: true })).toBeUndefined();
    expect(t.stop()).toBeUndefined();
  } finally {
    vi.restoreAllMocks();
    rmSync(t.root, { recursive: true, force: true });
  }
});

it("成功表示と失敗・読み取りだけ・別ポート・確認しないターンを区別し、入力値を残さない", () => {
  const t = turn();
  try {
    vi.spyOn(processes, "processes").mockReturnValue([]);
    expect(t.stop()).toBeUndefined();
    t.post("snapshot", '- button "仮押さえする"');
    t.post("click", "", "ログイン", "/tickets");
    t.post("click", "", "キャンセル", "/events/demo");
    onEvent({
      ...t.event,
      hook_event_name: "PostToolUse",
      tool_name: "mcp__playwright__browser_click",
      tool_input: { element: "キャンセル" },
      tool_response: "- Page URL: http://localhost:5200/performances/demo/seats",
    });
    expect(t.stop()).toBeUndefined();
    t.post("click", '- heading "仮押さえの確認"', "仮押さえする");
    expect(t.stop()).toBeUndefined();
    t.post("click", '- button "保存する"', "キャンセル", "/edit");
    t.post("click", "- status: 保存しました", "保存する", "/edit");
    expect(t.stop()).toBeUndefined();
    t.post("click", "- alert: 保存に失敗しました", "保存する", "/edit");
    expect(t.stop()).toContain("保存");
    t.post("click", '- button "決済に進む"', "決済に進む");
    t.post("wait_for", "- <changed> status [ref=e1]: 購入が確定しました", undefined, "/orders/demo");
    expect(t.stop()).toBeUndefined();
    t.post("click", '- heading "仮押さえの確認"', "仮押さえする");
    t.post("click", "- alert: 通信できませんでした", "決済に進む");
    t.post("snapshot", '- heading "仮押さえの確認"');
    expect(t.stop()).toContain("確定");
    t.post("click", "", "決済に進む", "/orders/demo");
    onEvent({
      ...t.event,
      hook_event_name: "PostToolUse",
      tool_name: "mcp__playwright__browser_find",
      tool_response: [{ type: "text", text: '### Result\n  - link "この注文のチケットを見る" [ref=e1]' }],
    });
    expect(t.stop()).toBeUndefined();
    t.post("click", "test@example.com", "ログイン");
    expect(readFileSync(join(t.root, "scratch/playwright/activity/check.save"), "utf8")).not.toContain("example.com");
    expect(t.stop()).toContain("確定");
  } finally {
    vi.restoreAllMocks();
    rmSync(t.root, { recursive: true, force: true });
  }
});

it("同じセッション ID でも別の作業場所には通知を持ち越さない", () => {
  const first = turn();
  const second = turn();
  try {
    vi.spyOn(processes, "processes").mockReturnValue([]);
    first.post("click", "", "ログイン");
    expect(second.stop()).toBeUndefined();
    expect(first.stop()).toContain("保存");
  } finally {
    vi.restoreAllMocks();
    for (const t of [first, second]) rmSync(t.root, { recursive: true, force: true });
  }
});
