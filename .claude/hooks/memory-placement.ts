/**
 * エージェントのメモリ（`~/.claude/projects/<名前>/memory/`）へ書く直前に、置き場の確かめを載せる（止めない）。
 *
 * なぜ要るか: 「決まりはリポジトリに書き、メモリにはこのマシン限定のことと public に書けないことだけ」は、
 * CLAUDE.md の1行と skill `claude-config` だけでは守られない。Claude Code のメモリ機能には「覚えたことはメモリへ」という
 * 組み込みの指示があり、「覚えておいて」と言われると skill を呼ぶ前にメモリへ書く。メモリはクローン・人・PC の間で
 * 共有されず、Codex にも効かない。書く瞬間を捕まえられるのはフックだけ。
 *
 * 止めないのは、このマシンだけのパスや public に書けないことはメモリが正しい置き場だから。
 * Bash は書き込みらしいもの（リダイレクト・`tee`・`sed -i`・`perl -i`・`cp`・`mv`・`touch`）だけを見る。読む・消すでは黙る。
 */
import { verbOf, type SimpleCommand } from "./lib/shell.ts";

const MEMORY = /\.claude\/projects\/[^/]+\/memory\//;
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const IN_PLACE = new Set(["sed", "perl"]);
const WRITERS = new Set(["tee", "cp", "mv", "touch"]);

export const MEMORY_PLACEMENT = [
  "エージェントのメモリへ書こうとしている。書く前に置き場を確かめる（このフックは止めない）:",
  "- メモリに置くのは、このマシン限定のこと（手元のパス・アカウントの分け方）と public に書けないことだけ。",
  "- このリポジトリで作業する誰にでも効くこと（「今後は〜する」という規約・手順・決定・事実）は、メモリではなくリポジトリへ書く。置き場は skill `claude-config` で決める。食い違ったらリポジトリが正。",
  "- その対応でしか使わないこと（今回の経緯・日付つきの出来事・作業中の進み具合）と、リポジトリに既にあることも書かない。メモリの索引は毎セッション読み込まれる。書くなら、他の対応でも使える言い回しにする。",
  "- 既にメモリへ書いてしまったなら、リポジトリへ移してメモリ側を消す。",
  "- 報告では「メモリに保存した」で済ませず、どこへ書いたか（メモリに残したならその理由）を1行で言う。",
].join("\n");

function writesMemory(command: SimpleCommand): boolean {
  if (command.redirectTargets.some((t) => MEMORY.test(t))) return true;
  const verb = verbOf(command);
  if (verb === undefined) return false;
  const args = command.argv.slice(1);
  if (!args.some((a) => MEMORY.test(a))) return false;
  if (WRITERS.has(verb)) return true;
  return IN_PLACE.has(verb) && args.some((a) => /^-[a-zA-Z]*i/.test(a));
}

/** 載せる文。メモリへの書き込みでなければ `undefined`。 */
export function memoryPlacement(
  tool: string,
  toolInput: Record<string, unknown>,
  commands: readonly SimpleCommand[] | undefined,
): string | undefined {
  if (WRITE_TOOLS.has(tool)) {
    const file = toolInput["file_path"] ?? toolInput["notebook_path"];
    return typeof file === "string" && MEMORY.test(file) ? MEMORY_PLACEMENT : undefined;
  }
  return commands?.some(writesMemory) ? MEMORY_PLACEMENT : undefined;
}
