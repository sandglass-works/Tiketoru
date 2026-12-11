/** worktree のpull の後の片づけ（.husky/post-merge）。一時リポジトリは fixture.ts。 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { create, fixture, POST_MERGE, run, SLOW } from "./fixture.ts";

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
});
