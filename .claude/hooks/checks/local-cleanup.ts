/**
 * 名前一致でプロセスをまとめて止める `pkill` / `killall` を止める。
 *
 * なぜ要るか: 「使い終わったら dev サーバーを止める」を素直に読むと `pkill -f vite` や `pkill workerd` になる。
 * 名前一致は持ち主を区別しないので、別のセッションや人が画面を確かめている dev サーバー、
 * 別のリポジトリの同じ名前のプロセスまで落とす。止めるのは PID を確かめた1件ずつにする。
 */
import { verbOf } from "../lib/shell.ts";
import type { Check } from "../lib/types.ts";

const KILLERS = new Set(["pkill", "killall"]);

const REASON =
  "名前一致の pkill / killall は、別のセッションや人が使っている dev サーバーまで止めてしまう。" +
  "自分が裏で立てたものは、立てたときのタスク（またはプロセス）の ID で止める。分からなければ、" +
  "`lsof -nP -iTCP:<ポート> -sTCP:LISTEN` で PID を引き、`lsof -a -p <PID> -d cwd` で作業場所が自分のものだと確かめてから `kill <PID>` する。";

export const localCleanupCheck: Check = ({ commands }) => {
  for (const command of commands ?? []) {
    const verb = verbOf(command);
    if (verb !== undefined && KILLERS.has(verb)) return REASON;
  }
  return undefined;
};
