/** worktree の消す（wt:rm / WorktreeRemove）。一時リポジトリは fixture.ts。 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { childEnv } from "../../tests/lib/child-env.ts";
import { REPO_ROOT } from "../../tests/lib/sources.ts";
import { cli, create, fixture, git, run, SLOW } from "./fixture.ts";
import { PORT_FILE } from "./layout.ts";

describe("消す（wt:rm / WorktreeRemove）", SLOW, () => {
  it("メインの作業場所と、登録されていないパスは消さない（W14）", () => {
    const { base, main } = fixture();
    expect(cli(main, ["rm", main]).status).not.toBe(0);
    mkdirSync(join(base, "stray"));
    expect(cli(main, ["rm", join(base, "stray")]).stderr).toMatch(/登録されていない|作業ツリーではない/);
    expect(existsSync(main) && existsSync(join(base, "stray"))).toBe(true);
  });

  it("worktree の中から呼んでも、渡したパスのリポジトリで判定する（自分の頂点を消さない）", () => {
    const { main } = fixture();
    const path = create(main, "chore-11-self");
    const r = cli(path, ["rm", main]);
    expect(r.status).not.toBe(0);
    expect(existsSync(path)).toBe(true);
  });

  it("中でプロセスが動いていれば消さずに PID を出す。止めれば消え、ブランチは残る（W13）", async () => {
    const { main } = fixture();
    const path = create(main, "chore-12-busy");
    const child = spawn("sleep", ["30"], { cwd: path, stdio: "ignore", env: childEnv() });
    try {
      await new Promise((r) => child.once("spawn", r));
      const r = cli(main, ["rm", "12-busy"]);
      expect(r.stderr).toContain(`PID: ${child.pid ?? ""}`);
      expect(existsSync(path)).toBe(true);
    } finally {
      child.kill();
    }
    await new Promise((r) => child.once("exit", r));
    expect(cli(main, ["rm", "12-busy"]).status).toBe(0);
    expect(existsSync(path)).toBe(false);
    expect(git(main, "branch", "--list", "chore/12-busy")).toContain("chore/12-busy");
  });

  it("その worktree の dev サーバーは止めてから消す（W13）", async () => {
    const { main } = fixture();
    const path = create(main, "chore-13-dev");
    const port = readFileSync(join(path, PORT_FILE), "utf8").trim();
    // 親（このテスト）は spawnSync の間は子を回収できず、止めた子がゾンビのまま「生きている」に見える。
    // 実際の dev サーバーと同じく、回収してくれる親（ここでは init）の下で動かす。
    const pid = run(path, "sh", [
      "-c",
      `"${process.execPath}" -e 'require("net").createServer().listen(${port})' >/dev/null 2>&1 & echo $!`,
    ]).stdout.trim();
    await new Promise((r) => setTimeout(r, 300));
    const r = cli(main, ["rm", path]);
    expect(r.stderr).toContain(`dev サーバーを止めた（PID: ${pid}）`);
    expect(existsSync(path)).toBe(false);
  });

  it("追跡外のファイルがあれば消さない。--force を使わない（W13）", () => {
    const { main } = fixture();
    const path = create(main, "chore-14-dirty");
    writeFileSync(join(path, "note.md"), "x\n");
    writeFileSync(join(path, "README.md"), "changed\n");
    const r = cli(main, ["rm", path]);
    // 行頭の状態の欄（` M`）を削りすぎず、ファイル名をそのまま出す。
    expect(r.stderr).toContain("（README.md note.md）");
    expect(existsSync(path)).toBe(true);
    for (const file of ["remove.ts", "prune.ts"]) {
      expect(readFileSync(join(REPO_ROOT, "scripts/worktree", file), "utf8")).not.toMatch(/"--force"/);
    }
  });
});
