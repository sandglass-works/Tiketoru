# git のフックから公開の見張り（scripts/public-guard/cli.ts）を呼ぶ共通の入口。husky は `sh -e` で呼ぶので POSIX sh で書く。
# Node はリポジトリが決めたもの（devEngines.runtime で node_modules/.bin に入る）を先に使う。
public_guard() {
  root="$(git rev-parse --show-toplevel)"
  node="$root/node_modules/.bin/node"
  [ -x "$node" ] || node=node
  "$node" "$root/scripts/public-guard/cli.ts" "$@"
}
