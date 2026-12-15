import { readFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { devOrigin, profileOf } from "../../scripts/browser/config.ts";
import { browserPids, processes, sessionChildren } from "../../scripts/browser/processes.ts";
import { cwdOf, listeners, mainRootOf } from "../../scripts/worktree/git.ts";
import { owns } from "../../scripts/worktree/layout.ts";
import { workTreeOf, type WorkTree } from "./lib/repo.ts";
import { firstTimeInSession } from "./lib/rules.ts";
import { finishSave, recordSave } from "./browser-save.ts";
import type { HookInput } from "./lib/types.ts";

interface Event extends HookInput {
  hook_event_name?: string;
  stop_hook_active?: boolean;
  tool_response?: unknown;
}

export function onEvent(input: Event): string | undefined {
  const tree = input.cwd && workTreeOf(input.cwd);
  const id = input.session_id;
  if (!tree || !id || !/^[\w-]+$/.test(id)) return;
  const mark = join(tree.root, "scratch", "playwright", "activity", id);
  const save = mark + ".save";
  if (input.hook_event_name === "PostToolUse" && input.tool_name?.startsWith("mcp__playwright__")) {
    mkdirSync(dirname(mark), { recursive: true });
    writeFileSync(mark, "");
    recordSave(save, devOrigin(tree.root, tree.isMainClone), input);
    return;
  }
  if (input.hook_event_name !== "Stop") return;
  const reminder = finishSave(save);
  if (input.stop_hook_active) return;
  const cleanup = cleanupReminder(tree, id, mark);
  return [reminder, cleanup].filter(Boolean).join("\n") || undefined;
}

function cleanupReminder(tree: WorkTree, id: string, mark: string) {
  const rows = processes();
  const descendants = sessionChildren(rows, process.ppid);
  if (!descendants.size) return;
  const messages: string[] = [];
  const idle = !existsSync(mark) || Date.now() - statSync(mark).mtimeMs >= 15 * 60_000;
  if (
    idle &&
    existsSync(profileOf(tree.root)) &&
    browserPids(rows, tree.root, 15 * 60).some((pid) => descendants.has(pid))
  ) {
    messages.push("画面確認が終わっていれば browser_close で閉じてください。");
  }
  const port = Number(new URL(devOrigin(tree.root, tree.isMainClone)).port);
  const main = mainRootOf(tree.root);
  const old = new Set(rows.filter((row) => descendants.has(row.pid) && row.seconds >= 600).map((row) => row.pid));
  if (listeners(port).some((pid) => old.has(pid) && owns(tree.root, main, cwdOf(pid) ?? ""))) {
    messages.push("自分が立てた dev サーバーを使い終えたら pnpm dev:stop で止めてください。");
  }
  const fresh = firstTimeInSession(
    messages.map((body) => ({ name: body.includes("browser_close") ? "browser-open" : "dev-open", body, paths: [] })),
    id,
  );
  if (fresh.length) return fresh.map((r) => r.body).join("\n");
  return undefined;
}

if (import.meta.main) {
  try {
    const reason = onEvent(JSON.parse(readFileSync(0, "utf8")) as Event);
    if (reason) process.stdout.write(JSON.stringify({ decision: "block", reason }));
  } catch {
    // プロセスの所有や入力を確かめられないときは素通り。
  }
}
