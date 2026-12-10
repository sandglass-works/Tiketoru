/**
 * git のフック（公開の見張り）を飛ばす操作を、エージェントから実行できないようにする。
 *
 * なぜ要るか: commit-msg・pre-commit・pre-push が public に出してはいけない文字列を止めるが、
 * `--no-verify`・`HUSKY=0`・`core.hooksPath` の付け替えで素通りできる。止まったときに飛ばして通すのが
 * いちばん起きやすい事故なので、その道を塞ぐ。人が手元で飛ばすのは止めない（ここはエージェントのフック）。
 */
import { gitSubcommand } from "../lib/shell.ts";
import type { Check } from "../lib/types.ts";

const REASON =
  "git のフック（公開の見張り）を飛ばす操作は、エージェントからは実行できません。" +
  "フックが止めたなら、出力に出た箇所を書き直してからやり直してください。誤検知なら規則（scripts/public-guard/）を直します。";

/** フックを飛ばすオプション。`commit` の `-n` は `--no-verify` の短い形。 */
const NO_VERIFY: Record<string, readonly string[]> = {
  commit: ["--no-verify", "-n"],
  push: ["--no-verify"],
  merge: ["--no-verify"],
  rebase: ["--no-verify"],
};

export const hookBypassCheck: Check = ({ tool, commands }) => {
  if (tool !== "Bash" || commands === undefined) return undefined;
  for (const command of commands) {
    if (command.assignments.some((a) => /^HUSKY=/.test(a))) return REASON;
    const git = gitSubcommand(command);
    if (git === undefined) continue;
    if (command.argv.some((a) => /core\.hooksPath/i.test(a))) return REASON;
    const flags = NO_VERIFY[git.sub] ?? [];
    if (git.args.some((a) => flags.includes(a) || (git.sub === "commit" && /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a))))
      return REASON;
  }
  return undefined;
};
