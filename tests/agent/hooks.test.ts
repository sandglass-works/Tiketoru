/**
 * エージェントのフック（.claude/hooks/）が、止めるべきコマンドを止め、日常のコマンドを通すこと。
 *
 * 手元の語の一覧は、テスト用の一覧を env で差し替える（実際の一覧の中身に結果を左右させない）。
 * 見本は字面を割って書く（このファイル自身が走査に当たらないように）。
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decide } from "../../.claude/hooks/pre-tool-use.ts";
import { LOCAL_LIST_ENV } from "../../scripts/public-guard/local.ts";
import { REPO_ROOT, sourceFiles } from "../lib/sources.ts";
import { settings } from "./helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "hooks-test-"));
const LOCAL_WORD = "himitsu" + "-no-kotoba";
const before = process.env[LOCAL_LIST_ENV];

beforeAll(() => {
  writeFileSync(join(dir, "list.txt"), `# テスト用\n${LOCAL_WORD}\n`);
  writeFileSync(join(dir, "body-ok.md"), "## 概要\n座席の仮押さえを入れる\n");
  writeFileSync(join(dir, "body-ng.md"), `## 概要\n${LOCAL_WORD} のため\n`);
  writeFileSync(
    join(dir, "merge.graphql"),
    'mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }\n',
  );
  writeFileSync(join(dir, "viewer.graphql"), "query { viewer { login } }\n");
  // ブランチの判定に使う作業ツリー（.git/HEAD だけを持つ）。
  for (const [name, branch] of [
    ["on-main", "main"],
    ["on-feat", "feat/7-x"],
  ] as const) {
    mkdirSync(join(dir, name, ".git"), { recursive: true });
    writeFileSync(join(dir, name, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
  }
  // 本体のクローン（on-main・on-feat。`.git` がディレクトリ）の中の、追加の worktree（`.git` がファイル）。
  mkdirSync(join(dir, "on-feat", "wt", "src"), { recursive: true });
  writeFileSync(join(dir, "on-feat", "wt", ".git"), `gitdir: ${join(dir, "on-feat", ".git", "worktrees", "wt")}\n`);
  mkdirSync(join(dir, "on-feat", "src"), { recursive: true });
  writeFileSync(join(dir, "on-feat", "src", "a.ts"), "x\n");
  process.env[LOCAL_LIST_ENV] = join(dir, "list.txt");
});

afterAll(() => {
  if (before === undefined) delete process.env[LOCAL_LIST_ENV];
  else process.env[LOCAL_LIST_ENV] = before;
});

const bash = (command: string, cwd = dir) => decide({ tool_name: "Bash", tool_input: { command }, cwd });
const read = (file_path: string) => decide({ tool_name: "Read", tool_input: { file_path }, cwd: REPO_ROOT });

const MUST_DENY: readonly [string, string][] = [
  ["PR の本文に手元の語", `gh pr create --title "x" --body "${LOCAL_WORD} の対応"`],
  ["issue の題に手元の語", `gh issue create -t "${LOCAL_WORD}" -b "本文"`],
  ["コメントにメールアドレス", `gh issue comment 3 --body "連絡は taro${"@"}gmail.com へ"`],
  ["本文のファイル", "gh pr create --title x --body-file body-ng.md"],
  ["本文のファイル（= の形）", "gh pr edit 2 --body-file=body-ng.md"],
  ["標準入力の本文", `gh pr create --title x --body-file - <<'EOF'\n${LOCAL_WORD}\nEOF`],
  ["$(cat <<EOF) の本文", `gh pr create --title x --body "$(cat <<'EOF'\n本文 ${LOCAL_WORD}\nEOF\n)"`],
  ["gh api の本文", `gh api repos/o/r/issues/1/comments -f body="${LOCAL_WORD}"`],
  ["gh api のファイルの項目", "gh api repos/o/r/issues -F body=@body-ng.md"],
  ["本文に手元の絶対パス", `gh pr comment 2 --body "ログは /Users/${"someone"}/x にある"`],
  ["リリースノート", `gh release create v1 --notes "${LOCAL_WORD}"`],
  ["--no-verify でのコミット", "git commit --no-verify -m x"],
  ["-n でのコミット", "git commit -nm x"],
  ["HUSKY=0", "HUSKY=0 git commit -m x"],
  ["env HUSKY=0", "env HUSKY=0 git push"],
  ["export HUSKY=0", "export HUSKY=0 && git commit -m x"],
  ["フックの置き場の付け替え", "git -c core.hooksPath=/dev/null commit -m x"],
  ["--no-verify での push", "git push --no-verify origin feat/1-x"],
  ["PR のマージ", "gh pr merge 3 --squash"],
  ["main への直接 push", "git push origin main"],
  ["秘密のファイルを読む", "cat .env"],
  ["秘密のファイルを検索する", "grep KEY .env.local"],
  ["秘密のファイルをコマンド置換で読む", "X=$(cat .dev.vars) && echo ok"],
  ["秘密のファイルを読み込む", "source .env"],
  ["秘密のファイルを入力にする", "wc -l < .dev.vars.production"],
  ["履歴の秘密のファイル", "git show HEAD:.env"],
  ["秘密のファイルへ書く", "echo X=1 >> .env"],
  ["GitHub のトークンを出す", "gh auth token"],
  ["GitHub のトークンを状態と一緒に出す", "gh auth status --show-token"],
  ["gh api の REST のマージ", "gh api -X PUT repos/o/r/pulls/3/merge"],
  [
    "gh api の GraphQL のマージ",
    `gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'`,
  ],
  ["GraphQL のマージをファイルで渡す", "gh api graphql -F query=@merge.graphql"],
  ["GraphQL のマージを長い形でファイルで渡す", "gh api graphql --field=query=@merge.graphql"],
  [
    "GraphQL のマージを標準入力で渡す",
    'gh api graphql --input - <<\'EOF\'\n{"query": "mutation { mergePullRequest }"}\nEOF',
  ],
  ["自動マージ", "gh pr merge 3 --auto --squash"],
  ["&& の後ろのマージ", "pnpm gate && gh pr merge 3"],
  ["シェルに渡したマージ", "bash -c 'gh pr merge 3'"],
  ["main への force push", "git push -f origin +main"],
  ["別名から main へ push", "git push origin HEAD:refs/heads/main"],
  ["main を消す", "git push origin :main"],
  ["全部のブランチを push", "git push --all origin"],
  ["git stash", "git stash"],
  ["git stash pop", "git stash pop"],
  ["git stash push", "git stash push -m x"],
  ["git config の書き込み", "git config user.name x"],
  ["git config --global の書き込み", "git config --global core.editor vim"],
  ["git config の消去", "git config --unset core.editor"],
  ["git config set", "git config set core.editor vim"],
  ["名前一致の pkill", "pkill -f vite"],
  ["名前一致の killall", "killall workerd"],
  ["sudo の pkill", "sudo pkill node"],
  ["後ろにつないだ pkill", "pnpm test; pkill -f workerd"],
];

/** 今いるブランチで行き先が決まる push。止めるのは main の上だけ。 */
const PUSH_BY_BRANCH: readonly [string, string, string, boolean][] = [
  ["main の上で引数なし", "git push", "on-main", true],
  ["main の上でリモートだけ", "git push origin", "on-main", true],
  ["main の上で HEAD", "git push -u origin HEAD", "on-main", true],
  ["cd で main へ移ってから", "cd on-main && git push", ".", true],
  ["git -C で main を指す", "git -C on-main push", ".", true],
  ["作業ブランチの上で引数なし", "git push", "on-feat", false],
  ["作業ブランチの上で HEAD", "git push -u origin HEAD", "on-feat", false],
  ["cd で作業ブランチへ移ってから", "cd on-feat && git push", ".", false],
  ["サブシェルの cd は外へ残らない", "(cd on-main) && git -C on-feat push", ".", false],
];

/** 場所で決まるブランチの切り替え。止めるのは本体のクローン（on-feat）の中だけ。 */
const SWITCH_BY_PLACE: readonly [string, string, string, boolean][] = [
  ["本体で git switch <ブランチ>", "git switch feat/9-x", "on-feat", true],
  ["本体で git switch -c", "git switch -c feat/9-x", "on-feat", true],
  ["本体で git switch -c（くっつけた形）", "git switch -cfeat/9-x", "on-feat", true],
  ["本体で git checkout -b", "git checkout -b feat/9-x origin/main", "on-feat", true],
  ["本体で git checkout <ブランチ>", "git checkout feat/9-x", "on-feat", true],
  ["本体で前のブランチへ", "git checkout -", "on-feat", true],
  ["本体で HEAD を外す", "git switch --detach origin/main", "on-feat", true],
  ["本体で gh pr checkout", "gh pr checkout 12", "on-feat", true],
  ["cd で本体へ入ってから", "cd on-feat && git switch feat/9-x", ".", true],
  ["git -C で本体を指す", "git -C on-feat checkout -b feat/9-x", ".", true],
  ["worktree の中から git -C で本体を指す", "git -C .. switch feat/9-x", "on-feat/wt", true],
  ["本体で main へ戻る", "git switch main", "on-feat", false],
  ["本体で main へ戻る（checkout）", "git checkout main && git pull --ff-only", "on-feat", false],
  ["本体でファイルを戻す", "git checkout -- src/a.ts", "on-feat", false],
  ["本体でコミットからファイルを戻す", "git checkout HEAD~1 -- src/a.ts", "on-feat", false],
  ["本体で在るパスを戻す", "git checkout src/a.ts", "on-feat", false],
  ["worktree の中での切り替え", "git switch -c feat/9-x", "on-feat/wt", false],
  ["worktree の中での gh pr checkout", "gh pr checkout 12", "on-feat/wt", false],
  ["cd で worktree へ入ってから", "cd wt && git checkout feat/9-x", "on-feat", false],
  ["git -C で worktree を指す", "git -C wt switch feat/9-x", "on-feat", false],
  ["git の外", "git switch feat/9-x", ".", false],
  ["行き先が分からない cd", 'cd "$X" && git switch feat/9-x', "on-feat", false],
  ["検索語として出るだけ", 'grep -rn "git switch -c" docs', "on-feat", false],
];

const MUST_ALLOW: readonly [string, string][] = [
  ["普通の PR", `gh pr create --title "座席の仮押さえ" --body "決済が終わったら確定する"`],
  ["普通の本文のファイル", "gh pr create --title x --body-file body-ok.md"],
  // 設計メモの関門は git の差分で決まるので、止める側は一時リポジトリで回す（design-memo.shell.test.ts）。
  ["本文に重い判断の語が出るだけ", `gh pr create --title "pgTable( と CREATE TABLE" --body "src/db と依存の追加"`],
  ["本文のファイルが手元の絶対パス", `gh pr create --title x --body-file ${join(dir, "body-ok.md")}`],
  ["読むだけの gh", `gh issue list --search "${LOCAL_WORD}"`],
  ["普通のコミット", "git commit -m 'feat: 座席の仮押さえ'"],
  ["フックの説明を探す", "grep -rn HUSKY docs"],
  ["作業ブランチへの push", "git push -u origin feat/1-x"],
  ["雛形を読む", "cat .env.example"],
  ["秘密のファイルの有無を見る", "test -f .env && ls -a .dev.vars"],
  ["秘密のファイルの名前を本文に書く", `gh pr comment 2 --body ".env は読まない"`],
  [
    "ヒアドキュメントの本文にマージと pkill",
    "gh issue comment 7 --body-file - <<'EOF'\n`gh pr merge` と `pkill` はフックが止める\nEOF",
  ],
  ["引用符の中の ; と止める語", `gh pr comment 3 --body "手順: pnpm gate; gh pr merge 3 は人が押す"`],
  ["検索語として出るだけ", `grep -rn -- "pkill" docs`],
  ["git stash を検索する", `grep -n "git stash" CLAUDE.md`],
  ["GraphQL の読み取り", "gh api graphql -F query=@viewer.graphql"],
  ["REST の読み取り", "gh api repos/o/r/pulls/3"],
  ["sub-issue の親付け", "gh api repos/o/r/issues/7/sub_issues -F sub_issue_id=1"],
  ["ログインの状態", "gh auth status"],
  ["git stash を読む", "git stash list && git stash show"],
  ["git config を読む", "git config --get user.name && git config --list --show-origin"],
  ["1回だけの -c", "git -c core.quotePath=false status"],
  ["PID を引いて kill", "lsof -nP -iTCP:5173 -sTCP:LISTEN && kill 12345"],
  ["ローカルの git merge", "git merge --ff-only origin/main"],
];

describe("エージェントのフック", () => {
  it.each(MUST_DENY)("止める: %s", async (_, command) => {
    expect(await bash(command)).toBeTypeOf("string");
  });

  it.each(MUST_ALLOW)("通す: %s", async (_, command) => {
    expect(await bash(command)).toBeUndefined();
  });

  it.each(PUSH_BY_BRANCH)("push の行き先（%s）", async (_, command, where, denied) => {
    const reason = await bash(command, join(dir, where));
    if (denied) expect(reason).toMatch(/main/);
    else expect(reason).toBeUndefined();
  });

  it.each(SWITCH_BY_PLACE)("ブランチの切り替え（%s）", async (_, command, where, denied) => {
    const reason = await bash(command, join(dir, where));
    if (denied) expect(reason).toMatch(/worktree/);
    else expect(reason).toBeUndefined();
  });

  it("止めた理由に手元の語そのものを出さない", async () => {
    const reason = await bash(`gh pr create --title x --body "${LOCAL_WORD}"`);
    expect(reason).toContain("手元の語の一覧の2行目");
    expect(reason).not.toContain(LOCAL_WORD);
  });

  it("秘密のファイルは Read 系の道具でも止める", async () => {
    expect(await read(".env")).toBeTypeOf("string");
    expect(await read(join(REPO_ROOT, ".dev.vars"))).toBeTypeOf("string");
    expect(await read(".env.example")).toBeUndefined();
    const tool = (tool_name: string, tool_input: Record<string, unknown>) =>
      decide({ tool_name, tool_input, cwd: REPO_ROOT });
    expect(await tool("Write", { file_path: ".env.local", content: "X=1" })).toBeTypeOf("string");
    expect(await tool("Edit", { file_path: ".dev.vars", old_string: "a", new_string: "b" })).toBeTypeOf("string");
    expect(await tool("Grep", { pattern: "KEY", glob: ".env*" })).toBeTypeOf("string");
    expect(await tool("Glob", { pattern: "**/.env.production" })).toBeTypeOf("string");
    expect(await tool("Grep", { pattern: ".env", path: "src" })).toBeUndefined();
  });

  it.each([
    ["JSON の項目が無い", {}],
    ["道具名だけ", { tool_name: "Bash" }],
    ["command が文字列でない", { tool_name: "Bash", tool_input: { command: 1 } }],
    ["閉じていない引用符", { tool_name: "Bash", tool_input: { command: `gh pr merge "3` } }],
  ])("判定できない入力（%s）は素通りする", async (_, input) => {
    expect(await decide(input)).toBeUndefined();
  });
});

describe("フックの登録と可搬性", () => {
  it("settings.json の PreToolUse に、Bash と Read 系の道具で登録されている", () => {
    const entries = settings().hooks["PreToolUse"] ?? [];
    const entry = entries.find((e) => e.hooks.some((h) => h.command.includes('run.sh" pre-tool-use.ts')));
    expect(entry?.matcher?.split("|")).toEqual(
      expect.arrayContaining(["Bash", "Read", "Edit", "MultiEdit", "Write", "NotebookEdit", "Grep", "Glob"]),
    );
  });

  it("worktree の入口は作成スクリプト1本（WorktreeCreate / WorktreeRemove に scripts/worktree/run.sh を登録）", () => {
    const hooks = settings().hooks;
    for (const [event, sub, timeout] of [
      ["WorktreeCreate", "new", 600],
      ["WorktreeRemove", "rm", 120],
    ] as const) {
      const hook = hooks[event]?.[0]?.hooks[0];
      // 利用者のシェル経由で起こす（ディレクトリで切り替える gh のアカウントや PATH を通す）。
      expect(hook?.command).toBe(`"\${SHELL:-/bin/sh}" -c 'exec "$CLAUDE_PROJECT_DIR/scripts/worktree/run.sh" ${sub}'`);
      expect(hook?.timeout).toBe(timeout);
    }
    // allow に書いても効かない（EnterWorktree は name を渡して作らせる）。
    expect(JSON.stringify(settings().permissions)).not.toContain("EnterWorktree");
  });

  it("checks/ の判定は、すべて checks/index.ts に登録されている", () => {
    const index = readFileSync(join(REPO_ROOT, ".claude/hooks/checks/index.ts"), "utf8");
    const files = sourceFiles({ roots: [".claude/hooks/checks"], ext: ["ts"] })
      .map((rel) => rel.slice(".claude/hooks/checks/".length))
      .filter((f) => f !== "index.ts");
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) expect(index, f).toContain(`./${f}`);
  });

  /** macOS では通り Linux で失敗する書き方（失敗が握り潰され、ガードが黙って効かなくなる）。 */
  it.each([".claude/hooks/run.sh", ".codex/hooks/claude-hooks.sh"])("%s に片方の OS だけの書き方が無い", (rel) => {
    const text = readFileSync(join(REPO_ROOT, rel), "utf8");
    expect(text).not.toMatch(/mktemp\s+(-\w+\s+)*-t\b/);
    expect(text).not.toMatch(/\bdate\s+-j\b/);
    expect(text).not.toMatch(/IFS=(?:'[^']*-[^']*'|"[^"]*-[^"]*"|[^\s'"]*-)/);
    expect(text).not.toMatch(/^\s*set\s+-\w*e/m);
  });
});

describe("画面確認の MCP", () => {
  const cwd = join(dir, "on-feat", "wt");
  const check = (name: string, input: Record<string, unknown>) =>
    decide({ tool_name: "mcp__playwright__browser_" + name, tool_input: input, cwd });
  beforeAll(() => writeFileSync(join(cwd, ".dev-port"), "5250"));
  it.each([
    ["navigate", { url: "https://example.com/" }],
    ["navigate", { url: "http://localhost:5251/" }],
    ["navigate", { url: "file:///tmp/" }],
    ["evaluate", { nested: [{ function: "() => location.assign('https://example.com/path')" }] }],
  ] as const)("MUST_DENY 別の接続先 %s", async (name, input) => {
    expect(await check(name, input)).toContain("http://localhost:5250");
  });
  it.each([
    ["navigate", { url: "http://localhost:5250/performances" }],
    ["close", {}],
    ["find", { text: "開催日" }],
  ] as const)("MUST_ALLOW 作業中の操作 %s", async (name, input) => {
    expect(await check(name, input)).toBeUndefined();
  });
});
