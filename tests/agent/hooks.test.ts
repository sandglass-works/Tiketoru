/**
 * エージェントのフック（.claude/hooks/）が、止めるべきコマンドを止め、日常のコマンドを通すこと。
 *
 * 手元の語の一覧は、テスト用の一覧を env で差し替える（実際の一覧の中身に結果を左右させない）。
 * 見本は字面を割って書く（このファイル自身が走査に当たらないように）。
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decide } from "../../.claude/hooks/pre-tool-use.ts";
import { LOCAL_LIST_ENV } from "../../scripts/public-guard/local.ts";
import { REPO_ROOT } from "../lib/sources.ts";

const dir = mkdtempSync(join(tmpdir(), "hooks-test-"));
const LOCAL_WORD = "himitsu" + "-no-kotoba";
const before = process.env[LOCAL_LIST_ENV];

beforeAll(() => {
  writeFileSync(join(dir, "list.txt"), `# テスト用\n${LOCAL_WORD}\n`);
  writeFileSync(join(dir, "body-ok.md"), "## 概要\n座席の仮押さえを入れる\n");
  writeFileSync(join(dir, "body-ng.md"), `## 概要\n${LOCAL_WORD} のため\n`);
  process.env[LOCAL_LIST_ENV] = join(dir, "list.txt");
});

afterAll(() => {
  if (before === undefined) delete process.env[LOCAL_LIST_ENV];
  else process.env[LOCAL_LIST_ENV] = before;
});

const bash = (command: string) => decide({ tool_name: "Bash", tool_input: { command }, cwd: dir });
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
];

const MUST_ALLOW: readonly [string, string][] = [
  ["普通の PR", `gh pr create --title "座席の仮押さえ" --body "決済が終わったら確定する"`],
  ["普通の本文のファイル", "gh pr create --title x --body-file body-ok.md"],
  ["本文のファイルが手元の絶対パス", `gh pr create --title x --body-file ${join(dir, "body-ok.md")}`],
  ["読むだけの gh", `gh issue list --search "${LOCAL_WORD}"`],
  ["普通のコミット", "git commit -m 'feat: 座席の仮押さえ'"],
  ["フックの説明を探す", "grep -rn HUSKY docs"],
  ["作業ブランチへの push", "git push -u origin feat/1-x"],
  ["雛形を読む", "cat .env.example"],
];

describe("エージェントのフック", () => {
  it.each(MUST_DENY)("止める: %s", async (_, command) => {
    expect(await bash(command)).toBeTypeOf("string");
  });

  it.each(MUST_ALLOW)("通す: %s", async (_, command) => {
    expect(await bash(command)).toBeUndefined();
  });

  it("止めた理由に手元の語そのものを出さない", async () => {
    const reason = await bash(`gh pr create --title x --body "${LOCAL_WORD}"`);
    expect(reason).toContain("手元の語の一覧の2行目");
    expect(reason).not.toContain(LOCAL_WORD);
  });

  it("秘密のファイルは Read でも止める", async () => {
    expect(await read(".env")).toBeTypeOf("string");
    expect(await read(".env.example")).toBeUndefined();
  });
});
