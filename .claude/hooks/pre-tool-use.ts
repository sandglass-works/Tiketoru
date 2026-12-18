/**
 * PreToolUse のフックの入口。止める判定（checks/）と、触ったパスの規約の注入（lib/rules.ts）を1回の起動で行う。
 * 1本にまとめているのは、Bash を呼ぶたびに Node を何本も起こさないため。判定ごとのテストは checks/ の単位で持つ。
 *
 * 作法（.claude/rules/agent-tooling.md にもある）:
 *   - 止めるときは `permissionDecision: "deny"` だけを返す。`"allow"` は返さない（通常の許可の流れを飛ばすため）。
 *     規約を載せるだけのときは `additionalContext` だけを返す（載せるためのフックが権限の穴にならないように）。
 *   - 判定できないとき（入力が壊れている・解析できない・部品が読めない）は何も出さずに終わる＝素通り。
 *     フックの故障で日常の作業が全部止まる方が害が大きい。最後の砦は settings.json の deny と git のフック。
 *   - 終了コードは常に 0（2 は PreToolUse では「ブロック」の意味になる）。
 */
import { readFileSync } from "node:fs";
import type { SimpleCommand } from "./lib/shell.ts";
import type { HookInput } from "./lib/types.ts";

interface Prepared {
  readonly tool: string;
  readonly toolInput: Record<string, unknown>;
  readonly cwd: string;
  readonly commands: readonly SimpleCommand[] | undefined;
}

async function prepare(input: HookInput): Promise<Prepared | undefined> {
  const tool = input.tool_name;
  if (typeof tool !== "string") return undefined;
  const toolInput = input.tool_input ?? {};
  const cwd = typeof input.cwd === "string" && input.cwd !== "" ? input.cwd : process.cwd();
  const { commandsOf } = await import("./lib/shell.ts");
  const source = typeof toolInput["command"] === "string" ? toolInput["command"] : undefined;
  const commands = tool === "Bash" && source !== undefined ? commandsOf(source, cwd) : undefined;
  if (tool === "Bash" && commands === undefined) return undefined;
  return { tool, toolInput, cwd, commands };
}

/** 止める理由。止めないなら `undefined`。 */
export async function decide(input: HookInput): Promise<string | undefined> {
  const ctx = await prepare(input);
  return ctx === undefined ? undefined : runChecks(ctx);
}

async function runChecks(ctx: Prepared): Promise<string | undefined> {
  const { CHECKS } = await import("./checks/index.ts");
  for (const check of CHECKS) {
    let reason: string | undefined;
    try {
      reason = check(ctx);
    } catch {
      continue;
    }
    if (reason !== undefined) return reason;
  }
  return undefined;
}

/** 触ったパスに当たる規約の本文。Bash の側は同じ規約をセッションで1回だけ。 */
async function rulesContext(ctx: Prepared, sessionId: string | undefined): Promise<string | undefined> {
  const path = await import("node:path");
  const { workTreeOf } = await import("./lib/repo.ts");
  const rules = await import("./lib/rules.ts");
  if (ctx.tool === "Write") {
    const file = ctx.toolInput["file_path"];
    if (typeof file !== "string") return undefined;
    const abs = path.resolve(ctx.cwd, file);
    const root = workTreeOf(path.dirname(abs))?.root;
    const rel = root === undefined ? undefined : rules.relativeToRoot(root, abs);
    if (root === undefined || rel === undefined) return undefined;
    const hits = rules.rulesFor(rules.loadRules(root), [rel]);
    return hits.length > 0 ? rules.formatRules(hits) : undefined;
  }
  if (ctx.tool === "Bash" && ctx.commands) {
    const root = workTreeOf(ctx.cwd)?.root;
    if (root === undefined) return undefined;
    const { resolveFrom } = await import("./lib/shell.ts");
    const rels = new Set<string>();
    for (const command of ctx.commands) {
      const words = [...command.argv.slice(1), ...command.redirectTargets].filter(rules.looksLikePath);
      for (const word of words) {
        const file = resolveFrom(command.cwd, word);
        if (file === undefined || rules.relativeToRoot(root, file) === undefined) continue;
        const owner = workTreeOf(path.dirname(file));
        if (owner) rels.add(path.relative(owner.root, file));
      }
    }
    const hits = rules.rulesFor(rules.loadRules(root), [...rels]);
    const fresh = rules.firstTimeInSession(hits, sessionId);
    return fresh.length > 0 ? rules.formatRules(fresh) : undefined;
  }
  return undefined;
}

/** フックの出力（JSON の文字列）。何も返さないなら `undefined`。 */
async function respond(input: HookInput): Promise<string | undefined> {
  const ctx = await prepare(input);
  if (ctx === undefined) return undefined;
  const reason = await runChecks(ctx);
  if (reason !== undefined) {
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    });
  }
  let context: string | undefined;
  try {
    const rules = await rulesContext(ctx, input.session_id);
    const checklist = ctx.commands
      ? (await import("./verify-before-pr.ts")).prChecklist(ctx.commands, input.session_id)
      : undefined;
    const memory = (await import("./memory-placement.ts")).memoryPlacement(ctx.tool, ctx.toolInput, ctx.commands);
    context = [memory, rules, checklist].filter(Boolean).join("\n\n") || undefined;
  } catch {
    return undefined;
  }
  return context === undefined
    ? undefined
    : JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: context } });
}

if (import.meta.main) {
  try {
    const out = await respond(JSON.parse(readFileSync(0, "utf8")) as HookInput);
    if (out !== undefined) process.stdout.write(out);
  } catch {
    // 素通り（上の作法）。
  }
}
