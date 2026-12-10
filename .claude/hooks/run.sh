#!/bin/sh
# フックを、リポジトリが決めた Node（devEngines.runtime で入るもの）で動かす入口。
# 使い方（settings.json）: "$CLAUDE_PROJECT_DIR/.claude/hooks/run.sh" pre-tool-use.ts
#
# Node が見つからない・フックが落ちたときは何も出さずに exit 0（素通り）。フックの故障で日常の作業を止めない。
# 終了コード 2 は PreToolUse で「ブロック」の意味になるので、常に 0 で終える。
root=${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null)}
[ -n "$root" ] || exit 0
node="$root/node_modules/.bin/node"
[ -x "$node" ] || node=$(command -v node 2>/dev/null) || exit 0
"$node" "$root/.claude/hooks/$1" 2>/dev/null
exit 0
