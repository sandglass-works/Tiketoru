#!/bin/sh
# worktree の入口（cli.ts）を、リポジトリが決めた Node（devEngines.runtime で node_modules/.bin に入るもの）で動かす。
# Claude Code の WorktreeCreate / WorktreeRemove フック（.claude/settings.json）と .husky/post-merge が呼ぶ。
# 呼ぶのはメインの作業場所に置いたこのファイル（フックは $CLAUDE_PROJECT_DIR から走る）。
# exec するのは、片づけの「中で動いているプロセス」の判定で自分を1つの PID に保つため。
root=$(cd "$(dirname "$0")/../.." && pwd)
node="$root/node_modules/.bin/node"
[ -x "$node" ] || node=node
exec "$node" "$root/scripts/worktree/cli.ts" "$@"
