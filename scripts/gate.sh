#!/usr/bin/env bash
# 品質ゲート。CI（.github/workflows/ci.yml）・push の前（.husky/pre-push）・手で叩く `pnpm gate` の3つが、これ1本を呼ぶ。
# 工程の中身をここだけに置き、CI と手元で書き分けない（片方だけ弱まるのを防ぐ）。工程を足すときもここに足す。
#
# ## レーン（並列）
#
#   A: typecheck → lint → build → deploy:check … 型の生成後に読み、ビルドが成功したらその生成物で dry-run する
#   B: browser:install → test     … node・workers・実ブラウザの層。VITEST_DB=1 なら実 DB も回す
#   C: format:check → duplicates → unused → audit:prod  … ソースの検査と本番依存の監査
#   D: browser:install → test:shell … B と同じ Chromium を使い、B の test と並行して走る
#
# 先に落ちた工程で打ち切らない。工程ごとのログを溜め、終わったら落ちた工程のログだけをまとめて出す
# （並列の出力は混ざって読めない。1回で全部の失敗を見せる方が、やり直しが少ない）。
#
# ## 最初に見るもの
#
# Node のメジャー版（.nvmrc）と、git のフックが入れるリポジトリ指定の env。どちらも重い工程より前に片付ける。
set -uo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)

# git のフックから呼ばれると `GIT_DIR` などが入る。残すとテストが一時ディレクトリで叩く git がこのリポジトリに当たる。
# shellcheck disable=SC2046
unset $(git rev-parse --local-env-vars)

# Node はリポジトリが入れたもの（devEngines.runtime で node_modules/.bin に入る）を使う。フックはマシンの PATH のまま呼ぶので先頭に足す。
export PATH="$ROOT/node_modules/.bin:$PATH"
want_node=$(tr -d ' \t\r' <.nvmrc | grep -v '^$' | head -1 | sed 's/^v//' | cut -d. -f1)
have_node=$(node -v 2>/dev/null | sed 's/^v//' | cut -d. -f1)
if [ -z "$want_node" ] || [ "$want_node" != "$have_node" ]; then
  echo "Node のメジャー版が違う（必要: ${want_node:-?}.x / 実行中: $(node -v 2>/dev/null || echo なし)）。pnpm install で .nvmrc の版を入れてから回す。" >&2
  exit 1
fi

# 止められたら（Ctrl-C・kill・端末を閉じた）、まだ走っているレーンをプロセスグループごと止めてから抜ける。
# レーンは下の `set -m` で自分のグループにいるので、親だけ止めても子孫（vitest のワーカーなど）は残る。
GATE_PID=$$
stop_lanes() {
  trap - INT TERM HUP
  echo
  echo "品質ゲートを止めた。レーンを止めてから抜ける"
  local pid
  for pid in $(jobs -pr); do
    kill -TERM -- "-$pid" 2>/dev/null
  done
  wait 2>/dev/null
  exit "$1"
}
trap 'stop_lanes 130' INT
trap 'stop_lanes 143' TERM
trap 'stop_lanes 129' HUP

# 親が trap を経ずに死んだ（kill -9）ときに、自分のレーンのグループを止める見張り。各レーンの先頭で呼ぶ。
guard_lane() {
  (
    while kill -0 "$GATE_PID" 2>/dev/null; do sleep 2; done
    kill -TERM 0 2>/dev/null
  ) &
}

LOGDIR=$(mktemp -d "${TMPDIR:-/tmp}/tiketoru-gate.XXXXXX")
STARTED=$(date +%s)

# 工程を回す step は別ファイルに置き、ここでは読むだけにする（自前の step を書き戻さない。理由は gate-step.sh の冒頭）。
. "$ROOT/scripts/lib/gate-step.sh"

echo "品質ゲート（4レーン並列）"

# 各レーンを自分のプロセスグループで起こす。`set -m` の下では背景のジョブの標準入力が端末のままなので、
# </dev/null で起こす（端末を読むと止まる。pre-push の標準入力は git が送る参照の一覧でもある）。
set -m
lanes=""

(
  guard_lane
  rc=0
  step typecheck pnpm run typecheck || rc=1
  step lint pnpm run lint || rc=1
  # ゲートのビルドにだけ検査用の値を渡す。ビルドが失敗したら以前の生成物で dry-run しない。
  HYPERDRIVE_ID=00000000000000000000000000000000 MEMBER_LIMIT_NAMESPACE=1 TURNSTILE_HOSTNAME=example.invalid \
    TURNSTILE_SITE_KEY=public-example MAIL_FROM=test@example.com STRIPE_RETURN_ORIGIN=https://example.invalid \
    step build pnpm run build || exit 1
  step deploy:check pnpm run deploy:check || rc=1
  exit $rc
) </dev/null &
lanes="$lanes $!"

(
  guard_lane
  step browser:install pnpm run browser:install || exit 1
  # D のプロセスも同じグループに入れ、割り込み時の後片づけを共有する。
  set +m
  step test pnpm run test &
  test_pid=$!
  rc=0
  step test:shell pnpm run test:shell || rc=1
  wait "$test_pid" || rc=1
  exit $rc
) </dev/null &
lanes="$lanes $!"

(
  guard_lane
  rc=0
  step format:check pnpm run format:check || rc=1
  step duplicates pnpm run duplicates || rc=1
  step unused pnpm run unused || rc=1
  step audit:prod pnpm run audit:prod || rc=1
  exit $rc
) </dev/null &
lanes="$lanes $!"

set +m

failed=0
for pid in $lanes; do
  wait "$pid" || failed=1
done
total=$(($(date +%s) - STARTED))

if [ "$failed" -eq 0 ]; then
  rm -rf "$LOGDIR"
  printf '品質ゲートを通過（%d秒）\n' "$total"
  exit 0
fi

echo
printf '品質ゲートで落ちた工程がある（%d秒）。ログ: %s\n' "$total" "$LOGDIR"
for rcfile in "$LOGDIR"/*.rc; do
  [ -f "$rcfile" ] || continue
  [ "$(cat "$rcfile")" = "0" ] && continue
  name=$(basename "$rcfile" .rc)
  echo
  echo "──── $name ────"
  cat "$LOGDIR/$name.log"
done
exit 1
