/**
 * 公開の見張りの入口。git のフック（.husky/）と手元の確認から呼ぶ。
 *
 *   node scripts/public-guard/cli.ts staged          … コミットに入る追加行・ファイル名・作者（pre-commit）
 *   node scripts/public-guard/cli.ts message <file>  … コミットメッセージ（commit-msg）
 *   node scripts/public-guard/cli.ts push            … push するコミットのメッセージ・作者・差分・ブランチ名（pre-push。標準入力は git が渡す）
 *   node scripts/public-guard/cli.ts text            … 標準入力の本文（issue・PR に貼る前の確認）
 *   node scripts/public-guard/cli.ts files <path…>   … 指定したファイル
 *
 * 見つかれば内容を伏せて一覧にし、終了コード 1。規則は rules.ts（一般）と local.ts（手元の語の一覧）。
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseCliArgs } from "../lib/args.ts";
import { loadRules, LOCAL_LIST_FILE } from "./local.ts";
import { isNoreplyAuthor, type Rule } from "./rules.ts";
import { formatFindings, scanText, type Finding } from "./scan.ts";

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

function git(args: readonly string[]): string {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    // 同期の呼び出しは詰まると git のフックごと返らなくなる。大きな push の差分でも足りる長さで打ち切る。
    timeout: 60_000,
  });
}

function gitOk(args: readonly string[]): boolean {
  try {
    git(args);
    return true;
  } catch {
    return false;
  }
}

/** `git diff -U0` の追加行を、ファイルごとの行番号つきで規則に当てる。ファイル名そのものも当てる。 */
export function scanDiff(diff: string, rules: readonly Rule[]): Finding[] {
  const findings: Finding[] = [];
  let file: string | undefined;
  let line = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("+++ ")) {
      const target = raw.slice(4);
      file = target === "/dev/null" ? undefined : target.replace(/^b\//, "");
      if (file !== undefined) findings.push(...scanText(`${file}（ファイル名）`, file, rules));
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (file !== undefined && raw.startsWith("+")) {
      findings.push(...scanText(file, raw.slice(1), rules, line));
      line += 1;
    }
  }
  return findings;
}

/** git が後で取り除く部分（`#` の行・切り取り線より後ろ）を外したコミットメッセージ。 */
export function messageBody(text: string): string {
  const cut = text.indexOf("# ------------------------ >8 ------------------------");
  return (cut >= 0 ? text.slice(0, cut) : text)
    .split("\n")
    .filter((l) => !l.startsWith("#"))
    .join("\n");
}

/** 作者の名前を規則に当て、メールアドレスが GitHub の noreply かを見る。 */
export function scanIdent(source: string, name: string, email: string, rules: readonly Rule[]): Finding[] {
  const findings = scanText(`${source}の名前`, name, rules);
  if (!isNoreplyAuthor(email)) {
    findings.push({
      source: `${source}のメールアドレス`,
      line: 1,
      rule: "GitHub の noreply 以外",
      masked: "（伏せる）",
    });
  }
  return findings;
}

function parseIdent(ident: string): { name: string; email: string } {
  const m = /^(.*?) <([^>]*)>/.exec(ident);
  return { name: m?.[1] ?? "", email: m?.[2] ?? "" };
}

function stagedFindings(rules: readonly Rule[]): Finding[] {
  const diff = git(["diff", "--cached", "--no-color", "--no-ext-diff", "-U0", "--diff-filter=ACMR"]);
  const author = parseIdent(git(["var", "GIT_AUTHOR_IDENT"]).trim());
  return [...scanDiff(diff, rules), ...scanIdent("コミットの作者", author.name, author.email, rules)];
}

const ZERO = /^0+$/;

/** pre-push の標準入力（`<local ref> <local sha> <remote ref> <remote sha>` の行）から、出ていくものを全部当てる。 */
function pushFindings(stdin: string, rules: readonly Rule[]): Finding[] {
  const findings: Finding[] = [];
  for (const row of stdin.split("\n")) {
    const [, localSha, remoteRef, remoteSha] = row.trim().split(/\s+/);
    if (localSha === undefined || remoteRef === undefined || remoteSha === undefined || ZERO.test(localSha)) continue;
    findings.push(...scanText("push 先のブランチ名", remoteRef, rules));
    const known = !ZERO.test(remoteSha) && gitOk(["cat-file", "-e", `${remoteSha}^{commit}`]);
    const commits = git(
      known ? ["rev-list", `${remoteSha}..${localSha}`] : ["rev-list", localSha, "--not", "--remotes"],
    )
      .split("\n")
      .filter((s) => s !== "");
    for (const sha of commits) {
      const [authorName = "", authorEmail = "", committerName = "", committerEmail = "", body = ""] = git([
        "show",
        "-s",
        "--format=%an%x00%ae%x00%cn%x00%ce%x00%B",
        sha,
      ]).split("\0");
      const short = sha.slice(0, 10);
      findings.push(...scanText(`コミット ${short} のメッセージ`, body, rules));
      findings.push(...scanIdent(`コミット ${short} の作者`, authorName, authorEmail, rules));
      findings.push(...scanIdent(`コミット ${short} のコミッター`, committerName, committerEmail, rules));
    }
    const base = known ? remoteSha : mergeBaseWithRemotes(localSha);
    findings.push(...scanDiff(git(["diff", "--no-color", "--no-ext-diff", "-U0", base, localSha]), rules));
  }
  return findings;
}

/** 新しいブランチの push で、どこからの差分を見るか。リモートの既定ブランチとの分岐点、無ければ空の木。 */
function mergeBaseWithRemotes(localSha: string): string {
  for (const ref of ["origin/HEAD", "origin/main"]) {
    if (!gitOk(["rev-parse", "--verify", "--quiet", ref])) continue;
    try {
      return git(["merge-base", localSha, ref]).trim();
    } catch {
      // 共通の祖先が無い（別の履歴）なら次へ。
    }
  }
  return EMPTY_TREE;
}

const HELP = `使い方: node scripts/public-guard/cli.ts <staged|message <file>|push|text|files <path…>>`;

function main(): number {
  const { positionals } = parseCliArgs(process.argv.slice(2), { options: {}, allowPositionals: true, usage: HELP });
  const [mode, ...rest] = positionals;
  const { rules, hasLocalList } = loadRules(process.cwd());
  if (!hasLocalList) {
    console.error(
      `public-guard: ${LOCAL_LIST_FILE} が無いので、一般の規則だけで見る（docs/public-repo.md「手元の語の一覧」）`,
    );
  }
  let findings: Finding[];
  switch (mode) {
    case "staged":
      findings = stagedFindings(rules);
      break;
    case "message": {
      const file = rest[0];
      if (file === undefined) throw new Error(HELP);
      findings = scanText("コミットメッセージ", messageBody(readFileSync(file, "utf8")), rules);
      break;
    }
    case "push":
      findings = pushFindings(readFileSync(0, "utf8"), rules);
      break;
    case "text":
      findings = scanText("標準入力", readFileSync(0, "utf8"), rules);
      break;
    case "files":
      findings = rest.flatMap((file) => scanText(file, readFileSync(file, "utf8"), rules));
      break;
    default:
      throw new Error(HELP);
  }
  if (findings.length === 0) return 0;
  console.error(
    [
      "public-guard: public なリポジトリに出してはいけない文字列がある。書き方を変えてからやり直す（docs/public-repo.md）。",
      "フックを飛ばして（--no-verify・HUSKY=0）通さない。誤検知なら規則を直す PR を出す。",
      formatFindings(findings),
    ].join("\n"),
  );
  return 1;
}

if (import.meta.main) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`public-guard: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}
