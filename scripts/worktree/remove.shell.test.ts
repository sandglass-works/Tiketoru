/** worktree の消す（wt:rm / WorktreeRemove）。一時リポジトリは fixture.ts。 */
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { CHILD_TIMEOUT_MS, childEnv } from "../../tests/lib/child-env.ts";
import { REPO_ROOT } from "../../tests/lib/sources.ts";
import { CLI, cli, create, fixture, git, SLOW } from "./fixture.ts";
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
    const program = `
      const server = require("node:net").createServer();
      server.listen(0, "127.0.0.1", () => process.send(server.address().port));
    `;
    const child = spawn(process.execPath, ["-e", program], {
      cwd: path,
      env: childEnv(),
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const exited = once(child, "exit");
    try {
      const [port]: unknown[] = await once(child, "message", { signal: AbortSignal.timeout(CHILD_TIMEOUT_MS) });
      if (typeof port !== "number") throw new Error("模擬 dev サーバーの待受ポートが取得できません");
      writeFileSync(join(path, PORT_FILE), `${port}\n`);

      // 親のイベントループを空け、wt:rm が止めた子をその場で回収する。
      const { stderr } = await promisify(execFile)(process.execPath, [CLI, "rm", path], {
        cwd: main,
        env: childEnv(),
        timeout: CHILD_TIMEOUT_MS,
      });
      expect(stderr).toContain(`dev サーバーを止めた（PID: ${child.pid}）`);
      expect(existsSync(path)).toBe(false);
    } finally {
      child.kill();
      await exited;
    }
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
