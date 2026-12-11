#!/usr/bin/env bash
#
# Codex の hook から、`.claude/settings.json` の hooks をそのまま流す変換。
#
# なぜ要るか:
#   本番の env を読ませない・本番へマージさせない・`.claude/rules/` を載せる、といった安全装置は
#   Claude Code の hook（`.claude/hooks/`）が持っている。Codex にも hook があるが、一覧を
#   `.codex/hooks.json` に書き写すと2箇所になり、片方だけに足した hook が黙って効かなくなる
#   （同じ判断は1箇所で決める）。しかも Codex は hook の宣言を変えるたびに
#   人の信頼（`/hooks`）をやり直させる。だから `.codex/hooks.json` はこのスクリプトを呼ぶ3行だけに
#   固定し、どの hook をどの道具で走らせるかは毎回 `.claude/settings.json` から読む。
#
# 何を直すか（Codex 0.147 の入力で確かめた形）:
#   - シェル … `tool_name: "Bash"`・`tool_input.command` で Claude Code と同じ。そのまま渡す。
#   - ファイルの編集 … `tool_name: "apply_patch"`・`tool_input.command` にパッチ本文。対象ファイル
#     （`*** Add File:` / `*** Update File:` / `*** Delete File:` / `*** Move to:`）ごとに
#     `tool_name: "Write"`・`tool_input.file_path`（絶対パス）へ直して渡す。更新も Write にするのは、
#     Codex には「読んだファイルの規約を載せる」仕組みが無く、Write として通さないと
#     `.claude/rules/` が載らないため。
#   - `$CLAUDE_PROJECT_DIR` … Codex には無いので、作業ツリーの頂点を入れる。あわせて `HOOK_CLIENT=codex`
#     を渡す（Claude Code と前提が違うところだけ hook 側で分ける）。
#   - Stop … 入力に `last_assistant_message` があるので、そのまま渡す。`stop_hook_active` が true
#     （止めたあとの続き）なら何もしない。Claude Code 側の hook は「自分がもう止めたか」を
#     Claude Code の transcript で見るが、Codex の transcript は形が違って読めず、止め続けるため。
#
# 出力: 各 hook の結果を1つにまとめて Codex の形で返す（Codex の出力の形は Claude Code と同じ）。
#   - 終了コード 2 か `permissionDecision: "deny"` … 止める（最初の1件で打ち切る）
#   - `permissionDecision: "ask"` … 人に確認させる（`allow` は採らない＝Codex 側の判断に任せる）
#   - `additionalContext` … つないで載せる
#   - Stop / PostToolUse の `decision: "block"` … 理由をつないで返す
#   上のどれでもない終了コードは hook の故障として無視する（Claude Code と同じく、故障で作業を止めない）。
#
# 判定できないとき（jq が無い・作業ツリーの外・settings.json が無い）は何もせず exit 0。
# 挙動はテスト（Codex と同じ形の入力でこのスクリプトを流す）で固定する。
set -uo pipefail

event=${1:-}
input=$(cat)

jq=/usr/bin/jq
[ -x "$jq" ] || jq=$(command -v jq || true)
[ -n "$jq" ] || exit 0

field() { "$jq" -r "$1 // empty" <<<"$input" 2>/dev/null; }

cwd=$(field '.cwd')
[ -n "$cwd" ] && [ -d "$cwd" ] || cwd=$PWD
[ "$cwd" = "/" ] || cwd=${cwd%/}
root=$(git -C "$cwd" rev-parse --show-toplevel 2>/dev/null) || exit 0
settings="$root/.claude/settings.json"
[ -r "$settings" ] || exit 0
export CLAUDE_PROJECT_DIR="$root" HOOK_CLIENT=codex

if [ "$event" = "Stop" ] && [ "$(field '.stop_hook_active')" = "true" ]; then
  exit 0
fi

# Codex の呼び出しを、Claude Code のツール名と入力の組（1行1件の JSON）へ直す。
claude_calls() {
  local tool path
  tool=$(field '.tool_name')
  case "$event:$tool" in
    Stop:*)
      "$jq" -c . <<<"$input"
      ;;
    PreToolUse:apply_patch | PostToolUse:apply_patch)
      field '.tool_input.command' |
        sed -n -E -e 's/^\*\*\* (Add|Update|Delete) File: (.+)$/\2/p' -e 's/^\*\*\* Move to: (.+)$/\1/p' |
        while IFS= read -r path; do
          case "$path" in /*) ;; *) path="$cwd/$path" ;; esac
          "$jq" -c --arg p "$path" '.tool_name = "Write" | .tool_input = {file_path: $p}' <<<"$input"
        done
      ;;
    PreToolUse:Bash | PostToolUse:Bash | PreToolUse:mcp__* | PostToolUse:mcp__*)
      "$jq" -c . <<<"$input"
      ;;
  esac
}

# `.claude/settings.json` の hooks.<event> を「matcher <US> command」の行で。区切りに空白以外
# （0x1f）を使うのは、matcher が空のとき `read` に先頭の空欄を詰められないようにするため。
sep=$'\x1f'
entries=$("$jq" -r --arg e "$event" --arg s "$sep" '
  .hooks[$e] // [] | .[] | (.matcher // "") as $m
  | .hooks[]? | select(.type == "command") | $m + $s + .command' "$settings" 2>/dev/null) || exit 0
[ -n "$entries" ] || exit 0

err=$(mktemp "${TMPDIR:-/tmp}/codex-hook.XXXXXX") || exit 0
trap 'rm -f "$err"' EXIT

deny="" ask="" block="" context=""
append() { if [ -n "$1" ]; then printf '%s\n\n%s' "$1" "$2"; else printf '%s' "$2"; fi; }

while IFS= read -r call; do
  [ -n "$call" ] || continue
  name=$("$jq" -r '.tool_name // empty' <<<"$call")
  while IFS="$sep" read -r matcher command; do
    [ -n "$command" ] || continue
    if [ -n "$matcher" ] && [ "$matcher" != "*" ]; then
      [[ $name =~ ^($matcher)$ ]] || continue
    fi
    out=$(printf '%s' "$call" | bash -c "$command" 2>"$err")
    code=$?
    if [ "$code" -eq 2 ]; then
      reason=$(cat "$err")
      [ -n "$reason" ] || reason="$command が止めた"
      if [ "$event" = "PreToolUse" ]; then
        deny=$reason
        break 2
      fi
      block=$(append "$block" "$reason")
      continue
    fi
    [ "$code" -eq 0 ] && [ -n "$out" ] || continue
    "$jq" -e 'type == "object"' >/dev/null 2>&1 <<<"$out" || continue
    decision=$("$jq" -r '.hookSpecificOutput.permissionDecision // empty' <<<"$out")
    reason=$("$jq" -r '.hookSpecificOutput.permissionDecisionReason // .reason // empty' <<<"$out")
    case "$decision" in
      deny)
        deny=${reason:-"$command が止めた"}
        break 2
        ;;
      ask) ask=$(append "$ask" "$reason") ;;
    esac
    if [ "$("$jq" -r '.decision // empty' <<<"$out")" = "block" ]; then
      block=$(append "$block" "${reason:-"$command が止めた"}")
    fi
    extra=$("$jq" -r '.hookSpecificOutput.additionalContext // empty' <<<"$out")
    [ -z "$extra" ] || context=$(append "$context" "$extra")
  done <<<"$entries"
done < <(claude_calls)

case "$event" in
  PreToolUse)
    if [ -n "$deny" ]; then
      "$jq" -n --arg r "$deny" \
        '{hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: $r}}'
    elif [ -n "$ask" ] || [ -n "$context" ]; then
      "$jq" -n --arg r "$ask" --arg c "$context" '{hookSpecificOutput: ({hookEventName: "PreToolUse"}
        + (if $r != "" then {permissionDecision: "ask", permissionDecisionReason: $r} else {} end)
        + (if $c != "" then {additionalContext: $c} else {} end))}'
    fi
    ;;
  PostToolUse)
    if [ -n "$block" ] || [ -n "$context" ]; then
      "$jq" -n --arg b "$block" --arg c "$context" '
        (if $b != "" then {decision: "block", reason: $b} else {} end)
        + (if $c != "" then {hookSpecificOutput: {hookEventName: "PostToolUse", additionalContext: $c}} else {} end)'
    fi
    ;;
  Stop)
    [ -z "$block" ] || "$jq" -n --arg b "$block" '{decision: "block", reason: $b}'
    ;;
esac
exit 0
