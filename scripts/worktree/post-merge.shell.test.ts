/** worktree のpull の後の片づけ（.husky/post-merge と、rebase の pull の .husky/post-rewrite）。一時リポジトリは fixture.ts。 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { create, fixture, git, POST_MERGE, POST_REWRITE, run, SLOW } from "./fixture.ts";

describe("pull の後の片づけ（.husky/post-merge）", SLOW, () => {
  const hook = (cwd: string, extra: Record<string, string> = {}) =>
    run(cwd, "sh", ["-e", POST_MERGE], { CI: "", SKIP_WT_PRUNE: "", ...extra });
  const log = (main: string) => join(main, ".git", "wt-prune.log");

  /** 片づけの代わり（遅い・環境を出す）を置く。 */
  function fakePrune(main: string, body: string) {
    mkdirSync(join(main, "scripts", "worktree"), { recursive: true });
    writeFileSync(join(main, "scripts", "worktree", "run.sh"), body);
  }

  async function waitFor(main: string, text: string): Promise<string> {
    for (let i = 0; i < 100; i += 1) {
      const s = existsSync(log(main)) ? readFileSync(log(main), "utf8") : "";
      if (s.includes(text)) return s;
      await new Promise((r) => setTimeout(r, 100));
    }
    return existsSync(log(main)) ? readFileSync(log(main), "utf8") : "";
  }

  it("worktree の中と SKIP_WT_PRUNE=1 では何もしない（W16）", () => {
    const { main } = fixture();
    fakePrune(main, "echo ran\n");
    const path = create(main, "chore-30-in");
    expect(hook(path).status).toBe(0);
    expect(hook(main, { SKIP_WT_PRUNE: "1" }).status).toBe(0);
    expect(existsSync(log(main))).toBe(false);
  });

  it("片づけの終わりを待たずに抜け、結果はログに残る（W16）", async () => {
    const { main } = fixture();
    fakePrune(main, "sleep 3\necho slow-prune-done\n");
    const started = Date.now();
    expect(hook(main).status).toBe(0);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await waitFor(main, "slow-prune-done")).toContain("slow-prune-done");
  });

  it("片づけを利用者のシェル経由で起こす（ディレクトリで切り替える gh のアカウントを通す）", async () => {
    const { base, main } = fixture();
    fakePrune(main, 'echo "gh=$GH_CONFIG_DIR"\n');
    const shell = join(base, "user-shell");
    writeFileSync(shell, '#!/bin/sh\nexport GH_CONFIG_DIR=from-user-shell\nexec /bin/sh "$@"\n', { mode: 0o755 });
    expect(hook(main, { SHELL: shell }).status).toBe(0);
    expect(await waitFor(main, "gh=")).toContain("gh=from-user-shell");
  });

  describe("rebase の pull（.husky/post-rewrite）", () => {
    /** husky の呼び方（`sh -e <フック>`）を真似た入口を、渡したフックの分だけ置く。 */
    function hooksDir(base: string, names: readonly string[]) {
      const dir = join(base, "hooks");
      mkdirSync(dir, { recursive: true });
      for (const name of names) {
        const target = name === "post-merge" ? POST_MERGE : POST_REWRITE;
        writeFileSync(join(dir, name), `#!/bin/sh\nexec sh -e "${target}" "$@"\n`, { mode: 0o755 });
      }
      return dir;
    }

    /** 本体に push していないコミットを1つ置き、origin に別のコミットを足す（rebase の pull が早送りにならない形）。 */
    function divergedMain() {
      const { base, main } = fixture();
      const other = join(base, "other");
      git(base, "clone", "-q", join(base, "origin.git"), other);
      writeFileSync(join(other, "b.txt"), "b\n");
      git(other, "add", ".");
      git(other, "commit", "-q", "-m", "upstream");
      git(other, "push", "-q", "origin", "main");
      writeFileSync(join(main, "a.txt"), "a\n");
      git(main, "add", "a.txt");
      git(main, "commit", "-q", "-m", "local");
      fakePrune(main, "echo prune-ran\n");
      return { base, main };
    }

    const pullRebase = (main: string, dir: string) =>
      run(main, "git", ["-c", `core.hooksPath=${dir}`, "-c", "pull.rebase=true", "pull", "-q"], {
        CI: "",
        SKIP_WT_PRUNE: "",
      });

    it("手元にコミットがあると、rebase の pull では post-merge が呼ばれない（post-rewrite が要る理由）", async () => {
      const { base, main } = divergedMain();
      expect(pullRebase(main, hooksDir(base, ["post-merge"])).status).toBe(0);
      await new Promise((r) => setTimeout(r, 500));
      expect(existsSync(log(main))).toBe(false);
    });

    it("post-rewrite を置けば、rebase の pull でも片づけが走る", async () => {
      const { base, main } = divergedMain();
      expect(pullRebase(main, hooksDir(base, ["post-merge", "post-rewrite"])).status).toBe(0);
      expect(await waitFor(main, "prune-ran")).toContain("prune-ran");
    });

    it("amend と worktree の中では何もしない", () => {
      const { main } = fixture();
      fakePrune(main, "echo ran\n");
      const path = create(main, "chore-31-in");
      const rewrite = (cwd: string, kind: string) =>
        run(cwd, "sh", ["-e", POST_REWRITE, kind], { CI: "", SKIP_WT_PRUNE: "" });
      expect(rewrite(main, "amend").status).toBe(0);
      expect(rewrite(path, "rebase").status).toBe(0);
      expect(existsSync(log(main))).toBe(false);
    });
  });
});
