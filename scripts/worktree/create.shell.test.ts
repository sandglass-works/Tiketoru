/** worktree の作る（wt:new / WorktreeCreate）。一時リポジトリは fixture.ts。 */
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { cli, create, fixture, git, run, SLOW, wtPath } from "./fixture.ts";
import { PORT_FILE, PORT_RANGE } from "./layout.ts";

/** bind できた時点でポートを確保する。他のプロセスが使っている番号だけを飛ばす。 */
async function listenInRange(server: Server): Promise<number> {
  for (let port = PORT_RANGE.first; port <= PORT_RANGE.last; port++) {
    try {
      await once(server.listen(port, "127.0.0.1"), "listening");
      return port;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EADDRINUSE")) throw error;
    }
  }
  throw new Error(`テスト用の待受ポートが ${PORT_RANGE.first}〜${PORT_RANGE.last} にありません`);
}

describe("作る（wt:new / WorktreeCreate）", SLOW, () => {
  it("フックの JSON から作り、stdout には worktree の絶対パスだけを出す（W1・W3）", () => {
    const { main } = fixture();
    const r = cli(main, ["new"], {}, JSON.stringify({ name: "chore-1-trial", cwd: main }));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(`${wtPath(main, "1-trial")}\n`);
    expect(git(main, "worktree", "list")).toContain("[chore/1-trial]");
  });

  it("既存の候補を自動整理するときも fixture が用意した gh を使う", () => {
    const { main } = fixture();
    git(main, "branch", "fix/7-candidate");
    // 親シェルの gh 設定を使うと、ここで問い合わせに失敗する。
    vi.stubEnv("WT_GH", "false");
    try {
      const result = cli(main, ["new", "chore-8-next"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).not.toContain("問い合わせられない");
      expect(git(main, "branch", "--list", "fix/7-candidate")).toContain("fix/7-candidate");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("origin/main から上流を付けずに切る（W6）", () => {
    const { main } = fixture();
    writeFileSync(join(main, "local.txt"), "x\n");
    git(main, "add", ".");
    git(main, "commit", "-q", "-m", "手元だけ");
    const path = create(main, "feat-2-base");
    expect(git(path, "rev-parse", "HEAD")).toBe(git(main, "rev-parse", "origin/main"));
    expect(run(path, "git", ["rev-parse", "--abbrev-ref", "@{upstream}"]).status).not.toBe(0);
  });

  it("同じ名前でもう一度呼ぶと、同じ場所のまま用意だけやり直す（W4）", () => {
    const { main } = fixture();
    const path = create(main, "chore-3-again");
    const port = readFileSync(join(path, PORT_FILE), "utf8");
    expect(create(main, "chore-3-again")).toBe(path);
    expect(readFileSync(join(path, PORT_FILE), "utf8")).toBe(port);
  });

  it("番号だけなら既にあるブランチへ入り直し、番号の無い名前は呼んだ側の HEAD から wt/ を切る", () => {
    const { main } = fixture();
    git(main, "branch", "fix/4-old");
    expect(git(create(main, "4"), "branch", "--show-current")).toBe("fix/4-old");
    expect(git(create(main, "agent-x1"), "branch", "--show-current")).toBe("wt/agent-x1");
  });

  it("同じ issue を持つ worktree があれば、種類や slug が違っても作らない（W7）", () => {
    const { main } = fixture();
    create(main, "feat-5-a");
    const r = cli(main, ["new", "fix-5-b"]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/#5 はもう .*で作業中/);
    expect(existsSync(wtPath(main, "5-b"))).toBe(false);
  });

  it("使えない名前では何も作らず、stdout に何も出さない（W3）", () => {
    const { main } = fixture();
    const r = cli(main, ["new", "6-no-kind"]);
    expect(r).toMatchObject({ status: 1, stdout: "" });
    expect(r.stderr).toMatch(/種類が無い/);
  });

  it("その worktree で git のフックが動かなければ、用意を失敗で終える（W11）", () => {
    const { main } = fixture();
    const r = cli(main, ["new", "chore-7-nohook"], { WT_INSTALL: "true" });
    expect(r).toMatchObject({ status: 1, stdout: "" });
    expect(r.stderr).toMatch(/pre-push が無い/);
    expect(r.stderr).toMatch(/用意が途中で止まった/);
  });

  it("秘密のファイルはメインから写し、既にあるものは上書きせず、値を出さない（W8）", () => {
    const { main } = fixture();
    writeFileSync(join(main, ".dev.vars"), "API_KEY=from-main\n");
    writeFileSync(join(main, ".dev.vars.example"), "API_KEY=\n");
    const r = cli(main, ["new", "chore-8-secret"]);
    const path = r.stdout.trim();
    expect(readFileSync(join(path, ".dev.vars"), "utf8")).toBe("API_KEY=from-main\n");
    expect(r.stderr).toContain(".dev.vars");
    expect(r.stderr).not.toContain("from-main");
    writeFileSync(join(path, ".dev.vars"), "API_KEY=changed\n");
    cli(main, ["setup", path]);
    expect(readFileSync(join(path, ".dev.vars"), "utf8")).toBe("API_KEY=changed\n");
  });

  it("待受ポートは範囲から、他の worktree と listen 中のものを避けて選ぶ（W9）", async () => {
    const { main } = fixture();
    await using first = createServer();
    await using second = createServer();
    // 2本目は必ず使用中の候補に当たる。外部のプロセスが先頭を使っていても同じ条件を作れる。
    const occupied = [await listenInRange(first), await listenInRange(second)];
    const a = Number(readFileSync(join(create(main, "chore-9-a"), PORT_FILE), "utf8"));
    const b = Number(readFileSync(join(create(main, "chore-10-b"), PORT_FILE), "utf8"));
    expect(occupied).not.toContain(a);
    expect(occupied).not.toContain(b);
    expect(b).not.toBe(a);
    expect([a, b].every((p) => p >= PORT_RANGE.first && p <= PORT_RANGE.last)).toBe(true);
  });
});
