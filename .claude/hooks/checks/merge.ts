/**
 * PR のマージ（merge queue へ入れることを含む）と `main` への直接 push を、エージェントから押せないようにする。
 *
 * なぜ要るか: マージしてよいかの判断（いま入れてよいか）はエージェントから見えない。
 * settings.json の deny（`Bash(gh pr merge:*)`）は先頭一致なので、`gh api …/pulls/1/merge` のように
 * 途中に merge が来る形や、`&&` でつないだ後ろを捕まえられない。ここは解析したコマンドごとに見る。
 * deny と線をそろえる（2つの仕組みで線が違うと、どちらが効いたか分からない）。
 * ローカルの `git merge` は通す（push で初めて外へ出る）。
 */
import { gitSubcommand, verbOf } from "../lib/shell.ts";
import type { Check } from "../lib/types.ts";

const DEFAULT_BRANCH = "main";
const API_MERGE = [
  /(^|\/)pulls\/[^/\s]+\/merge\b/,
  /mergePullRequest/,
  /enablePullRequestAutoMerge/,
  /enqueuePullRequest/,
  /(^|\/)merges$/,
];

const REASON =
  "PR のマージと main への直接 push は、エージェントからは実行できません（取り消せず、入れてよいかの判断はエージェントから見えない）。" +
  "回避策を探さず、PR の URL を人に渡して止まってください。";

export const mergeCheck: Check = ({ commands }) => {
  for (const command of commands ?? []) {
    if (verbOf(command) === "gh") {
      const positional = command.argv.slice(1).filter((a) => !a.startsWith("-"));
      if (positional[0] === "pr" && positional[1] === "merge") return REASON;
      if (positional[0] === "api" && command.argv.some((a) => API_MERGE.some((re) => re.test(a)))) return REASON;
    }
    const git = gitSubcommand(command);
    if (git?.sub === "push" && pushesDefaultBranch(git.args)) return REASON;
  }
  return undefined;
};

function pushesDefaultBranch(args: readonly string[]): boolean {
  const refspecs = args.filter((a) => !a.startsWith("-")).slice(1);
  return refspecs.some((spec) => {
    const target = (spec.split(":").pop() ?? spec).replace(/^\+/, "");
    return target === DEFAULT_BRANCH || target === `refs/heads/${DEFAULT_BRANCH}`;
  });
}
