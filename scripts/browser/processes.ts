import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { cwdOf } from "../worktree/git.ts";
import { configPath, mcpArgs, profileOf } from "./config.ts";

export interface ProcessRow {
  pid: number;
  parent: number;
  seconds: number;
  command: string;
}

export function processRows(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(.+)$/.exec(line);
    if (m?.[7])
      rows.push({
        pid: Number(m[1]),
        parent: Number(m[2]),
        seconds: Number(m[3] ?? 0) * 86400 + Number(m[4] ?? 0) * 3600 + Number(m[5]) * 60 + Number(m[6]),
        command: m[7],
      });
  }
  return rows;
}

export function processes(): ProcessRow[] {
  const output = execFileSync("ps", ["-xww", "-o", "pid=,ppid=,etime=,command="], {
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return processRows(output);
}

const SHELL_NAMES = ["chrome-headless-shell", "headless_shell"];

export function browserPids(rows: ProcessRow[], root: string, minSeconds: number): number[] {
  const arg = " --user-data-dir=" + profileOf(root) + " ";
  return rows
    .filter(({ command, seconds }) => {
      const executable = command.slice(0, command.indexOf(" --"));
      return (
        seconds >= minSeconds &&
        SHELL_NAMES.includes(basename(executable)) &&
        (command + " ").includes(arg) &&
        !command.includes(" --type=")
      );
    })
    .map((row) => row.pid);
}

/** 明示的な終了では、所有を再確認して1件ずつ SIGTERM を送り、ブラウザ本体が終了するまで待つ。 */
export function reapBrowsers(root: string, dryRun: boolean, minSeconds = 0): number[] {
  if (!existsSync(profileOf(root))) return [];
  return stopMatching(
    (rows) => {
      const candidates = browserPids(rows, root, minSeconds);
      if (!minSeconds) return candidates;
      const own = sessionChildren(rows, process.ppid);
      if (candidates.some((pid) => own.has(pid)))
        console.error("このセッションのブラウザは browser_close で閉じてください。");
      return candidates.filter((pid) => !own.has(pid));
    },
    dryRun,
    SHELL_NAMES,
  );
}

/** 削除する作業ツリーに結び付けて起動した stdio サーバーだけを終了する。個人用や他の作業場所の MCP は対象外。 */
export function closeWorktreeMcp(root: string): void {
  if (!existsSync(configPath(root))) return;
  const cli = join(root, "node_modules", "playwright", "cli.js");
  if (!existsSync(cli)) return;
  const suffix = " " + realpathSync(cli) + " " + mcpArgs(root).join(" ");
  stopMatching(
    (rows) =>
      rows
        .filter((row) => row.command.endsWith(suffix) && /(?:^|\/)node\s/.test(row.command) && cwdOf(row.pid) === root)
        .map((row) => row.pid),
    false,
    ["node"],
  );
}

function stopMatching(select: (rows: ProcessRow[]) => number[], dryRun: boolean, executables: string[]): number[] {
  const targets = select(processes());
  if (dryRun || targets.length === 0) return targets;
  for (const pid of targets) {
    if (!select(processes()).includes(pid)) continue;
    // ps の command は引数も含む。シグナルを送る直前に OS が返す実行ファイル名も照合する。
    try {
      const name = execFileSync("ps", ["-p", String(pid), "-o", "comm="], {
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      if (!executables.includes(basename(name))) throw new Error(`PID ${pid} の持ち主を確かめられません。`);
      process.kill(pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH" && select(processes()).includes(pid)) throw error;
    }
  }
  const until = Date.now() + 5000;
  while (select(processes()).length > 0) {
    if (Date.now() >= until)
      throw new Error("ブラウザが終了していません。browser_close で閉じてから片づけてください。");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  return targets;
}

/** エディタなどの共通の祖先まで遡らない。実行中のセッションが見分けられないときは対象を空にする。 */
export function sessionChildren(rows: ProcessRow[], from: number): Set<number> {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const seen = new Set<number>();
  let pid = from;
  while (!seen.has(pid)) {
    seen.add(pid);
    const row = byPid.get(pid);
    if (!row) break;
    if (/\bcodex\s+app-server\b/.test(row.command)) return new Set();
    if (/^(?:[^\n]*\/)?(?:claude|codex)(?:\s|$)/.test(row.command.split(" --")[0] ?? "")) {
      const descendants = new Set([pid]);
      const queue = [pid];
      for (const parent of queue) {
        for (const child of rows) {
          if (child.parent === parent && !descendants.has(child.pid)) {
            descendants.add(child.pid);
            queue.push(child.pid);
          }
        }
      }
      return descendants;
    }
    pid = row.parent;
  }
  return new Set();
}
