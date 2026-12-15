import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { HookInput } from "./lib/types.ts";

// MCP の本文は通知の判定にだけ使う。入力値・宛先・画面の写しを印に含めない。
function responseText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(responseText).join("\n");
  if (!value || typeof value !== "object") return "";
  if ("content" in value) return responseText(value.content);
  if ("text" in value && typeof value.text === "string") return value.text;
  return "";
}

export function recordSave(mark: string, origin: string, input: HookInput & { tool_response?: unknown }) {
  const text = responseText(input.tool_response);
  const action = input.tool_name?.replace(/^mcp__playwright__browser_/, "");
  if (action === "close") return;
  const link = /^- Page URL: (\S+)/m.exec(text)?.[1] ?? input.tool_input?.["url"];
  const page = typeof link === "string" ? URL.parse(link) : null;
  const last = existsSync(mark) ? readFileSync(mark, "utf8") : "";
  const label = input.tool_input?.["element"];
  const payment = /決済に進む|決済をやり直す/;
  const paying = last === "paying" || (typeof label === "string" && payment.test(label));
  if (last === "saved" && !paying) return;
  if (page && page.origin !== origin) return;
  // 「押した」だけでは通信失敗も含む。直後の画面か、その後の再確認で成功の表示を見る。
  const changed = /^(?:click|press_key|type|fill_form|select_option)$/.test(action ?? "");
  const submit = (value: string) => /保存|確定|登録|仮押さえ/.test(value) || payment.test(value);
  const form =
    page &&
    (/^\/performances\/[^/]+\/(queue|seats)\/?$/.test(page.pathname) ||
      (typeof label === "string" && submit(label)) ||
      text.split("\n").some((line) => /- button "/.test(line) && submit(line)));
  const pending = last === "pending" || last === "paying" || (changed && (form || (!page && last === "form")));
  const success = paying
    ? /購入が確定しました|この注文のチケットを見る/
    : /(?:保存|登録|確定|仮押さえ)しました|仮押さえの確認|この注文のチケットを見る/;
  const result = text
    .split("\n")
    .some(
      (line) =>
        /- (?:<changed> )?(?:heading|status|alert|text|generic|paragraph|link)\b/.test(line) && success.test(line),
    );
  if (pending) writeFileSync(mark, result ? "saved" : paying ? "paying" : "pending");
  else if (page) writeFileSync(mark, form ? "form" : "");
}

export function finishSave(mark: string) {
  if (!existsSync(mark)) return;
  const state = readFileSync(mark, "utf8");
  rmSync(mark, { force: true });
  if (state !== "pending" && state !== "paying") return;
  return "保存・確定の成功を確認できません。ログインやキャンセルだけなら、手元の確認用データで最後まで試してください。pnpm ui:dev で起動した場合は、確認後に browser_close と同じ作業場所の pnpm dev:stop で一時データを破棄できます。";
}
