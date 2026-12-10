/**
 * 公開の見張りの規則（scripts/public-guard/）が、止めるべきものを止め、普通の文を通すこと。
 *
 * 見本は字面を割って書く（このファイル自身が走査・GitHub の push protection に当たらないように）。
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { messageBody, scanDiff, scanIdent } from "../scripts/public-guard/cli.ts";
import { mainCheckoutRoot, parseLocalList } from "../scripts/public-guard/local.ts";
import { GENERIC_RULES, isNoreplyAuthor } from "../scripts/public-guard/rules.ts";
import { mask, scanText } from "../scripts/public-guard/scan.ts";

const hits = (text: string) => scanText("x", text, GENERIC_RULES);

describe("一般の規則", () => {
  it.each([
    ["Anthropic / OpenAI の API キー", "sk-ant-api03-" + "b1".repeat(20)],
    ["GitHub のトークン", "ghp_" + "c3".repeat(18)],
    ["AWS のアクセスキー", "AKIA" + "F".repeat(16)],
    ["Stripe の秘密鍵", "sk_" + "test_" + "4eC39HqLyjWDarjtT1zdp7dc"],
    ["Stripe の Webhook 署名鍵", "whsec_" + "a1".repeat(16)],
    ["秘密鍵のブロック", "-----BEGIN RSA " + "PRIVATE KEY-----"],
    ["Cloudflare のアカウント ID", "CLOUDFLARE_ACCOUNT_ID=" + "0a".repeat(16)],
    ["接続文字列のパスワード", "postgres://owner:Ab12Cd34Ef56" + "@db.example.com/app"],
    ["手元の絶対パス", "/Users/" + "someone/dev/app"],
    ["手元の絶対パス", "C:\\" + "Users\\someone"],
    ["ホームの下のフォルダ構成", "cd ~/" + "work/app"],
    ["メールアドレス", "taro" + "@gmail.com"],
    ["メールアドレス", "1234+name" + "@users.noreply.github.com"],
  ])("%s を止める", (rule, sample) => {
    expect(hits(sample).map((f) => f.rule)).toContain(rule);
  });

  it.each([
    "OPENAI_API_KEY=sk-xxx",
    "postgres://postgres:postgres@localhost:5432/app",
    "postgres://u:${DATABASE_PASSWORD}@db.example.com/app",
    "CLOUDFLARE_ACCOUNT_ID=",
    "`/Users/...` のように書かない",
    "~/.claude/settings.json",
    "~/Library/Application Support",
    "test@example.com",
    "Co-Authored-By: Claude <noreply@anthropic.com>",
    "git@github.com:owner/repo.git",
    "pnpm@10.34.9",
    "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    "@types/node",
    "座席を仮押さえして、決済が終わったら確定する",
  ])("普通の文は通す: %s", (text) => {
    expect(hits(text)).toEqual([]);
  });

  it("見つかったものを伏せ、行番号を出す", () => {
    const [finding] = scanText("README.md", "a\nb\n" + "taro" + "@gmail.com", GENERIC_RULES);
    expect(finding).toMatchObject({ source: "README.md", line: 3, rule: "メールアドレス", masked: "ta…（14文字）" });
    expect(mask("ab")).toBe("**");
  });

  it("コミットの作者は GitHub の noreply だけ", () => {
    expect(isNoreplyAuthor("1234+someone" + "@users.noreply.github.com")).toBe(true);
    expect(isNoreplyAuthor("someone" + "@users.noreply.github.com")).toBe(true);
    expect(isNoreplyAuthor("noreply@github.com")).toBe(true);
    expect(isNoreplyAuthor("taro" + "@gmail.com")).toBe(false);
    expect(scanIdent("作者", "someone", "taro" + "@gmail.com", GENERIC_RULES)).toHaveLength(1);
  });
});

describe("手元の語の一覧", () => {
  const rules = parseLocalList(
    ["# 見出し", "", "Secret-Word", "re:\\bfoo(bar)?\\b", "名前の語"].join("\n"),
  );

  it("語は大文字小文字を区別せず部分一致、re: は正規表現", () => {
    expect(rules).toHaveLength(3);
    expect(scanText("x", "a secret-word b", rules).map((f) => f.rule)).toEqual(["手元の語の一覧の3行目"]);
    expect(scanText("x", "FooBar", rules).map((f) => f.rule)).toEqual(["手元の語の一覧の4行目"]);
    expect(scanText("x", "food", rules)).toEqual([]);
    expect(scanText("x", "この名前の語は", rules)).toHaveLength(1);
  });

  it("報告に語そのものを出さない", () => {
    const [finding] = scanText("x", "secret-word", rules);
    expect(finding?.rule).not.toContain("secret");
    expect(finding?.masked).toBe("se…（11文字）");
  });

  it("壊れた正規表現は行番号つきで落とす", () => {
    expect(() => parseLocalList("re:(")).toThrow(/1 行目/);
  });
});

describe("本体のクローンの頂点", () => {
  it("linked worktree の中からでも本体を指す", () => {
    const base = mkdtempSync(join(tmpdir(), "public-guard-"));
    const main = join(base, "main");
    mkdirSync(join(main, ".git", "worktrees", "wt"), { recursive: true });
    writeFileSync(join(main, ".git", "worktrees", "wt", "commondir"), "../..\n");
    const wt = join(main, ".claude", "worktrees", "wt");
    mkdirSync(join(wt, "src"), { recursive: true });
    writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`);
    expect(mainCheckoutRoot(join(wt, "src"))).toBe(main);
    expect(mainCheckoutRoot(main)).toBe(main);
  });
});

describe("差分とコミットメッセージの読み方", () => {
  it("追加行だけを、ファイルの行番号で当てる", () => {
    const diff = [
      "diff --git a/docs/a.md b/docs/a.md",
      "--- a/docs/a.md",
      "+++ b/docs/a.md",
      "@@ -10,0 +11,2 @@",
      "+普通の行",
      "+連絡先は taro" + "@gmail.com",
      "@@ -20 +22 @@",
      "-消した行 hanako" + "@gmail.com",
      "+置き換えた行",
    ].join("\n");
    expect(scanDiff(diff, GENERIC_RULES).map((f) => `${f.source}:${f.line}`)).toEqual(["docs/a.md:12"]);
  });

  it("ファイル名も当てる", () => {
    const diff = ["+++ b/notes/taro" + "@gmail.com.md", "@@ -0,0 +1 @@", "+x"].join("\n");
    expect(scanDiff(diff, GENERIC_RULES).map((f) => f.source)).toEqual(["notes/taro" + "@gmail.com.md（ファイル名）"]);
  });

  it("git が取り除くコメントと切り取り線の後ろは見ない", () => {
    const text = [
      "件名",
      "# On branch x taro" + "@gmail.com",
      "本文",
      "# ------------------------ >8 ------------------------",
      "diff の中の hanako" + "@gmail.com",
    ].join("\n");
    expect(messageBody(text)).toBe("件名\n本文\n");
  });
});
