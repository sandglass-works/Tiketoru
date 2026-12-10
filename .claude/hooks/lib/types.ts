import type { SimpleCommand } from "./shell.ts";

/** PreToolUse の入力（使う項目だけ）。Claude Code と、Codex から変換した入力の両方が来る。 */
export interface HookInput {
  readonly tool_name?: string;
  readonly tool_input?: Record<string, unknown>;
  readonly cwd?: string;
  readonly session_id?: string;
}

export interface CheckContext {
  readonly tool: string;
  readonly toolInput: Record<string, unknown>;
  readonly cwd: string;
  /** Bash のときだけ。解析できなかったら `undefined`（判定せず素通り）。 */
  readonly commands: readonly SimpleCommand[] | undefined;
}

/** 止める理由を返す。止めないなら `undefined`。**許可（allow）は返さない**（通常の許可の流れを飛ばすため）。 */
export type Check = (ctx: CheckContext) => string | undefined;

/** 文字列の項目を取り出す。 */
export function stringField(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}
