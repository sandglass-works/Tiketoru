/** tests/agent の共通部品。子プロセスの env と打ち切りは tests/lib/child-env.ts を通す。 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CHILD_TIMEOUT_MS, childEnv } from "../lib/child-env.ts";
import { REPO_ROOT, sourceFiles } from "../lib/sources.ts";

export const ROOT = REPO_ROOT.replace(/\/$/, "");
export const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

/** 一覧が空なら投げる（走査が空振りして黙って緑になるのを防ぐ）。 */
function nonEmpty(what: string, list: string[]): string[] {
  if (list.length === 0) throw new Error(`${what} が1件も見つからない（走査が空振りしていないか確かめる）`);
  return list;
}

/** skill の名前（`.claude/skills/<名前>/SKILL.md` のディレクトリ名）。 */
export const skillNames = () =>
  nonEmpty(
    "skill",
    sourceFiles({ roots: [".claude/skills"] })
      .flatMap((rel) => /^\.claude\/skills\/([^/]+)\/SKILL\.md$/.exec(rel)?.[1] ?? [])
      .sort(),
  );

/** 規約のファイル名（`.claude/rules/*.md`）。 */
export const ruleFiles = () =>
  nonEmpty(
    "規約",
    sourceFiles({ roots: [".claude/rules"], ext: ["md"] })
      .map((rel) => rel.slice(".claude/rules/".length))
      .filter((f) => !f.includes("/"))
      .sort(),
  );

/** frontmatter（`---` で囲んだ先頭）を、`key: value` の1行ずつの辞書と本文に分ける。 */
export function frontmatter(text: string): { fields: Record<string, string>; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  const fields: Record<string, string> = {};
  for (const line of (m?.[1] ?? "").split("\n")) {
    const kv = /^([\w-]+):\s*(.*)$/.exec(line);
    if (kv?.[1]) fields[kv[1]] = kv[2] ?? "";
  }
  return { fields, body: m ? text.slice(m[0].length) : text };
}

/** 字数の上限に当たったときの文。上限は「棚卸しせよ」の合図なので、削り方の置き場を指す。 */
export function overBudgetMessage(what: string, chars: number, limit: number): string {
  return (
    `${what} が ${chars} 字で、上限 ${limit} 字を超えた。書き足すのをやめて終わらせず、` +
    "skill `claude-config` の「上限に当たったとき」の観点で棚卸しして空けてから足す。削っても要るなら上限を上げ、理由を PR 本文に書く。"
  );
}

/** フックの出力（使う項目だけ）。 */
export interface HookOutput {
  readonly hookSpecificOutput?: {
    readonly permissionDecision?: string;
    readonly permissionDecisionReason?: string;
    readonly additionalContext?: string;
  };
}

export const hookOutput = (stdout: string) => JSON.parse(stdout) as HookOutput;

/** .claude/settings.json（使う項目だけ）。 */
export interface Settings {
  readonly permissions: Record<"allow" | "deny" | "ask", string[]>;
  readonly hooks: Record<string, { matcher?: string; hooks: { type: string; command: string; timeout?: number }[] }[]>;
}

export const settings = () => JSON.parse(read(".claude/settings.json")) as Settings;

/** PreToolUse のフックを、settings.json と同じ入口（run.sh）で1回流す。 */
export function runHook(input: unknown): { stdout: string; status: number | null } {
  const r = spawnSync(join(ROOT, ".claude", "hooks", "run.sh"), ["pre-tool-use.ts"], {
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    env: childEnv({ CLAUDE_PROJECT_DIR: ROOT }),
    timeout: CHILD_TIMEOUT_MS,
  });
  return { stdout: r.stdout, status: r.status };
}
