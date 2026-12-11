/**
 * PR のマージ（merge queue へ入れることを含む）と `main` への直接 push を、エージェントから押せないようにする。
 *
 * なぜ要るか: マージしてよいかの判断（いま入れてよいか）はエージェントから見えない。
 * settings.json の deny（`Bash(gh pr merge *)`）は先頭一致なので、`gh api …/pulls/1/merge` のように
 * 途中に merge が来る形や、`&&` でつないだ後ろを捕まえられない。ここは解析したコマンドごとに見る。
 * deny と線をそろえる（2つの仕組みで線が違うと、どちらが効いたか分からない）。
 *
 * 見る口:
 *   - `gh pr merge`、`gh api` の引数・`-F key=@file` のファイル・`--input` の本文に出るマージの口（REST と GraphQL）
 *   - `git push` の行き先が `main`。refspec を書かない push（`git push`・`git push origin`）と `HEAD` は、
 *     その場所でいま出しているブランチを行き先とみなす。`--all`・`--mirror` は `main` も押すので止める。
 * ローカルの `git merge` は通す（push で初めて外へ出る）。
 */
import { outgoingPieces } from "../lib/gh.ts";
import { currentBranch } from "../lib/repo.ts";
import { gitSubcommand, gitWorkDir, positionalArgs, verbOf } from "../lib/shell.ts";
import type { Check } from "../lib/types.ts";

const DEFAULT_BRANCH = "main";
const API_MERGE = [
  /(^|\/)pulls\/[^/\s]+\/merge\b/,
  /mergePullRequest/,
  /enablePullRequestAutoMerge/,
  /enqueuePullRequest/,
  /(^|\/)merges$/,
];
/** 値を取る push のオプション（refspec と取り違えないように飛ばす）。 */
const PUSH_VALUE_FLAGS = new Set(["--repo", "--receive-pack", "--exec", "-o", "--push-option"]);

const REASON =
  "PR のマージと main への直接 push は、エージェントからは実行できません（取り消せず、入れてよいかの判断はエージェントから見えない）。" +
  "回避策を探さず、PR の URL を人に渡して止まってください。";

export const mergeCheck: Check = ({ commands, cwd }) => {
  const stdinTexts = (commands ?? []).flatMap((c) => c.stdinTexts);
  for (const command of commands ?? []) {
    if (verbOf(command) === "gh") {
      const [group, sub] = positionalArgs(command);
      if (group === "pr" && sub === "merge") return REASON;
      if (group === "api") {
        const pieces = outgoingPieces(command, command.cwd ?? cwd, stdinTexts);
        if (pieces.some((p) => API_MERGE.some((re) => re.test(p.text)))) return REASON;
      }
    }
    const git = gitSubcommand(command);
    if (git?.sub === "push" && pushesDefaultBranch(git.args, gitWorkDir(command, git.dir))) return REASON;
  }
  return undefined;
};

function pushesDefaultBranch(args: readonly string[], where: string | undefined): boolean {
  if (args.includes("--all") || args.includes("--mirror") || args.includes("--branches")) return true;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] ?? "";
    if (PUSH_VALUE_FLAGS.has(a)) {
      i += 1;
      continue;
    }
    if (!a.startsWith("-")) positional.push(a);
  }
  const refspecs = positional.slice(1);
  const here = () => (where === undefined ? undefined : currentBranch(where));
  if (refspecs.length === 0) return here() === DEFAULT_BRANCH;
  return refspecs.some((spec) => {
    const target = (spec.split(":").pop() ?? spec).replace(/^\+/, "");
    if (target === "HEAD" || target === "@") return here() === DEFAULT_BRANCH;
    return target === DEFAULT_BRANCH || target === `refs/heads/${DEFAULT_BRANCH}`;
  });
}
