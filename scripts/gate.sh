#!/usr/bin/env bash
# 品質ゲート。CI（.github/workflows/ci.yml）・push の前（.husky/pre-push）・手で叩く `pnpm gate` の3つが、これ1本を呼ぶ。
# 工程の中身をここだけに置き、CI と手元で書き分けない（片方だけ弱まるのを防ぐ）。工程を足すときもここに足す。
#
# ## レーン（並列）
#
#   A: typecheck → lint → build   … typecheck が生成する型（.cloudflare/types）を lint と build が読む。並べると生成物の
#                                    取り合いで、同じコミットでも順番次第で落ちるので直列にする
#   B: test                       … node と workers の層
#   C: format:check               … 誰とも競合しない
#   D: test:shell                 … フックやスクリプトを子プロセスごと起こすテスト
#
# 先に落ちた工程で打ち切らない。工程ごとのログを溜め、終わったら落ちた工程のログだけをまとめて出す
# （並列の出力は混ざって読めない。1回で全部の失敗を見せる方が、やり直しが少ない）。
#
# レーンの前に、全レーンが読む生成物（Workers の型）を1回だけ作る（types）。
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

# Workers の型（.cloudflare/types）は、レーンを起こす前に1回だけ生成する。tsc を使う走査テスト（レーン B）と lint が読むので、
# typecheck（レーン A）の中で初めて書かれると、書きかけのファイルを読んで型が抜ける（CI の新しいチェックアウトで起きた）。
# 中身が変わらなければ cf は書き直さないので、typecheck の中の生成はこの後は何も書かない。落ちても続け、ゲートは落とす。
pre_rc=0
step types pnpm run types || pre_rc=1

# 各レーンを自分のプロセスグループで起こす。`set -m` の下では背景のジョブの標準入力が端末のままなので、
# </dev/null で起こす（端末を読むと止まる。pre-push の標準入力は git が送る参照の一覧でもある）。
set -m
lanes=""

(
  guard_lane
  rc=0
  step typecheck pnpm run typecheck || rc=1
  step lint pnpm run lint || rc=1
  step build pnpm run build || rc=1
  exit $rc
) </dev/null &
lanes="$lanes $!"

(
  guard_lane
  step test pnpm run test
) </dev/null &
lanes="$lanes $!"

(
  guard_lane
  step format:check pnpm run format:check
) </dev/null &
lanes="$lanes $!"

(
  guard_lane
  step test:shell pnpm run test:shell
) </dev/null &
lanes="$lanes $!"
set +m

failed=$pre_rc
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
