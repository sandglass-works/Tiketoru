/**
 * 公開の見張りの入口（scripts/public-guard/cli.ts）を、一時的な git リポジトリで git のフックと同じ形に起こす。
 *
 * 一時リポジトリの作者は、テストの中だけで noreply か実在しうる宛先に切り替える（このリポジトリの設定には触らない）。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { LOCAL_LIST_ENV } from "../scripts/public-guard/local.ts";
import { CHILD_TIMEOUT_MS, childEnv } from "./lib/child-env.ts";
import { REPO_ROOT } from "./lib/sources.ts";

const CLI = join(REPO_ROOT, "scripts/public-guard/cli.ts");
const NOREPLY = "1+someone" + "@users.noreply.github.com";
const LOCAL_WORD = "himitsu" + "-no-kotoba";

let repo: string;
let env: NodeJS.ProcessEnv;

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
}

function guard(args: string[], input?: string) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: repo,
    env,
    input,
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
  });
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "public-guard-repo-"));
  const list = join(repo, "..", `${repo.split("/").pop() ?? "x"}-list.txt`);
  writeFileSync(list, `${LOCAL_WORD}\n`);
  env = childEnv({
    [LOCAL_LIST_ENV]: list,
    GIT_AUTHOR_NAME: "someone",
    GIT_AUTHOR_EMAIL: NOREPLY,
    GIT_COMMITTER_NAME: "someone",
    GIT_COMMITTER_EMAIL: NOREPLY,
    GIT_CONFIG_GLOBAL: "/dev/null",
  });
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "# app\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
});

describe("staged（pre-commit）", () => {
  it("普通の変更は通す", () => {
    writeFileSync(join(repo, "a.md"), "座席の仮押さえ\n");
    git("add", ".");
    expect(guard(["staged"]).status).toBe(0);
  });

  it("追加行の手元の語を止め、語を出さずに場所を出す", () => {
    writeFileSync(join(repo, "a.md"), `一行目\n${LOCAL_WORD}\n`);
    git("add", ".");
    const result = guard(["staged"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a.md:2（手元の語の一覧の1行目）");
    expect(result.stderr).not.toContain(LOCAL_WORD);
  });

  it("作者が noreply でなければ止める", () => {
    env = { ...env, GIT_AUTHOR_EMAIL: "taro" + "@gmail.com" };
    writeFileSync(join(repo, "a.md"), "x\n");
    git("add", ".");
    expect(guard(["staged"]).stderr).toContain("コミットの作者のメールアドレス");
  });
});

describe("message（commit-msg）", () => {
  it("メッセージの手元の語を止め、コメント行は見ない", () => {
    const file = join(repo, "MSG");
    writeFileSync(file, `件名\n# ${LOCAL_WORD}\n`);
    expect(guard(["message", file]).status).toBe(0);
    writeFileSync(file, `件名 ${LOCAL_WORD}\n`);
    expect(guard(["message", file]).status).toBe(1);
  });
});

describe("push（pre-push）", () => {
  it("新しいブランチの、まだ出ていないコミットのメッセージと差分を見る", () => {
    git("switch", "-q", "-c", "feat/1-x");
    writeFileSync(join(repo, "b.md"), "普通\n");
    git("add", ".");
    git("commit", "-q", "-m", `feat: ${LOCAL_WORD}`);
    const sha = git("rev-parse", "HEAD").trim();
    const result = guard(["push"], `refs/heads/feat/1-x ${sha} refs/heads/feat/1-x ${"0".repeat(40)}\n`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("のメッセージ");
  });

  it("出ていくものが普通なら通す", () => {
    const sha = git("rev-parse", "HEAD").trim();
    expect(guard(["push"], `refs/heads/main ${sha} refs/heads/main ${"0".repeat(40)}\n`).status).toBe(0);
  });
});

describe("text（貼る前の確認）", () => {
  it("標準入力を見る", () => {
    expect(guard(["text"], "普通の本文").status).toBe(0);
    expect(guard(["text"], `本文 ${LOCAL_WORD}`).status).toBe(1);
  });
});
