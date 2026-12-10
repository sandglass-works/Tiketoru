/**
 * PreToolUse のフックの入口。止める判定（checks/）を1回の起動でまとめて流す。
 *
 * 作法:
 *   - 止めるときは `permissionDecision: "deny"` だけを返す。`"allow"` は返さない（通常の許可の流れを飛ばすため）。
 *   - 判定できないとき（入力が壊れている・解析できない・部品が読めない）は何も出さずに終わる＝素通り。
 *     フックの故障で日常の作業が全部止まる方が害が大きい。最後の砦は settings.json の deny と git のフック。
 *   - 終了コードは常に 0（2 は PreToolUse では「ブロック」の意味になる）。
 */
import { readFileSync } from "node:fs";
import type { HookInput } from "./lib/types.ts";

export async function decide(input: HookInput): Promise<string | undefined> {
  const tool = input.tool_name;
  if (typeof tool !== "string") return undefined;
  const toolInput = input.tool_input ?? {};
  const cwd = typeof input.cwd === "string" && input.cwd !== "" ? input.cwd : process.cwd();

  const { commandsOf } = await import("./lib/shell.ts");
  const { CHECKS } = await import("./checks/index.ts");
  const source = typeof toolInput["command"] === "string" ? toolInput["command"] : undefined;
  const commands = tool === "Bash" && source !== undefined ? commandsOf(source) : undefined;
  if (tool === "Bash" && commands === undefined) return undefined;

  for (const check of CHECKS) {
    let reason: string | undefined;
    try {
      reason = check({ tool, toolInput, cwd, commands });
    } catch {
      continue;
    }
    if (reason !== undefined) return reason;
  }
  return undefined;
}

if (import.meta.main) {
  try {
    const reason = await decide(JSON.parse(readFileSync(0, "utf8")) as HookInput);
    if (reason !== undefined) {
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: reason,
          },
        }),
      );
    }
  } catch {
    // 素通り（上の作法）。
  }
}
