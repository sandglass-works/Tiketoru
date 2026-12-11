# git のフックの共通の入口。husky は `sh -e` で呼ぶので POSIX sh で書く。
# Node と道具（lint-staged・eslint・prettier）は、リポジトリが決めたもの（devEngines.runtime で node_modules/.bin に入る）を先に使う。
PATH="$(git rev-parse --show-toplevel)/node_modules/.bin:$PATH"
export PATH

# 公開の見張り（scripts/public-guard/cli.ts）を呼ぶ。
public_guard() {
  root="$(git rev-parse --show-toplevel)"
  node="$root/node_modules/.bin/node"
  [ -x "$node" ] || node=node
  "$node" "$root/scripts/public-guard/cli.ts" "$@"
}
