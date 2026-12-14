# 品質ゲート（scripts/gate.sh）のレーンが1工程ずつ回す部品。bash で source して使う。
#
#   LOGDIR=<工程ごとのログ（<名前>.log）と終了コード（<名前>.rc）の置き場>
#   GATE_TIMING_FILE は工程ごとの要約の書込先。コマンドが要約を書いたときだけ step が表示する。
#   step <名前> <コマンド…>   … 1工程を回して ✔／✘ を1行出す。戻り値は工程の終了コード
#
# ## 中の変数は必ず local にする
#
# レーンは `rc=0; step a … || rc=1; step b … || rc=1; exit $rc` の形で失敗を集める。bash の関数の変数は local を
# 付けない限りグローバルなので、step の中で `rc` を書き換えると、次の工程の冒頭でそれまでの失敗が消え、最後の工程が
# 通ったレーンは 0 で終わる（落ちた工程があるのに「通過」と出る）。呼ぶ側の変数名を知らなくても壊れないよう全部 local にし、
# 名前も被りにくいもの（step_rc）にする。この挙動は tests/gate.shell.test.ts が固定する。

step() {
  local step_name=$1 step_start step_sec step_rc=0
  local timing_file="$LOGDIR/$step_name.timing"
  shift
  step_start=$(date +%s)
  GATE_TIMING_FILE="$timing_file" "$@" >"$LOGDIR/$step_name.log" 2>&1 || step_rc=$?
  step_sec=$(($(date +%s) - step_start))
  echo "$step_rc" >"$LOGDIR/$step_name.rc"
  if [ "$step_rc" -eq 0 ]; then
    printf '  ✔ %-14s %3ds\n' "$step_name" "$step_sec"
  else
    printf '  ✘ %-14s %3ds  (終了コード %s)\n' "$step_name" "$step_sec" "$step_rc"
  fi
  if [ -f "$timing_file" ]; then
    cat "$timing_file"
  fi
  return "$step_rc"
}
