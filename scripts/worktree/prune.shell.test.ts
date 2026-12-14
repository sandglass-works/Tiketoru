/** worktree のマージ済みの片づけ（wt:prune）。一時リポジトリは fixture.ts。 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cli, fixture, git, wtPath, SLOW } from "./fixture.ts";

describe("マージ済みの片づけ（wt:prune）", SLOW, () => {
  function worktree(main: string, suffix: string): string {
    const path = wtPath(main, suffix);
    git(main, "worktree", "add", "--no-track", "-b", `chore/${suffix}`, path, "origin/main");
    return path;
  }

  type MergedPr = { branch: string; oid: string };
  function prune(main: string, prs: MergedPr[], ...args: string[]) {
    const nodes = prs.map((pr, i) => ({ number: i + 1, headRefName: pr.branch, headRefOid: pr.oid }));
    return cli(main, ["prune", "--no-fetch", ...args], { WT_TEST_PRS: JSON.stringify(nodes) });
  }

  it("マージ済みで綺麗な worktree とブランチを消し、戻し方を出す。dry-run は何も消さない（W15）", () => {
    const { main } = fixture();
    const path = worktree(main, "20-done");
    const sha = git(main, "rev-parse", "chore/20-done");
    const merged = [{ branch: "chore/20-done", oid: sha }];
    expect(prune(main, merged, "--dry-run").stderr).toContain("消す予定: worktree");
    expect(existsSync(path)).toBe(true);
    const r = prune(main, merged);
    expect(r.stderr).toContain(`git branch chore/20-done ${sha}`);
    expect(existsSync(path)).toBe(false);
    expect(git(main, "branch", "--list", "chore/20-done")).toBe("");
  });

  it("条件を1つでも外したものは残し、理由を出す（dry-run でも同じ判定）", () => {
    const { main } = fixture();
    const dirty = worktree(main, "21-dirty");
    writeFileSync(join(dirty, "AGENTS.md"), "x\n");
    const ahead = worktree(main, "22-ahead");
    const merged = git(main, "rev-parse", "chore/22-ahead");
    writeFileSync(join(ahead, "more.txt"), "x\n");
    git(ahead, "add", ".");
    git(ahead, "commit", "-q", "-m", "マージの後に足した");
    const prs = [
      { branch: "chore/21-dirty", oid: git(main, "rev-parse", "chore/21-dirty") },
      { branch: "chore/22-ahead", oid: merged },
    ];
    for (const args of [["--dry-run"], []]) {
      const r = prune(main, prs, ...args);
      expect(r.stderr).toMatch(/残す chore\/21-dirty: .*AGENTS\.md/);
      expect(r.stderr).toMatch(/残す chore\/22-ahead: .*後にコミット/);
    }
    expect(existsSync(dirty) && existsSync(ahead)).toBe(true);
  });

  it("GitHub に問い合わせられなければ、ブランチは何も消さない", () => {
    const { main } = fixture();
    const path = worktree(main, "23-nogh");
    const r = cli(main, ["prune", "--no-fetch"], { WT_GH: "false" });
    expect(r.stderr).toMatch(/問い合わせられない/);
    expect(existsSync(path)).toBe(true);
  });

  it("detached HEAD の worktree は、HEAD が origin/main に取り込み済みなら消す", () => {
    const { main } = fixture();
    const path = wtPath(main, "detached");
    git(main, "worktree", "add", "-q", "--detach", path, "origin/main");
    prune(main, []);
    expect(existsSync(path)).toBe(false);
  });

  it("メインの作業場所で開いているブランチは消さない", () => {
    const { main } = fixture();
    git(main, "switch", "-q", "-c", "chore/24-here");
    const r = prune(main, [{ branch: "chore/24-here", oid: git(main, "rev-parse", "HEAD") }]);
    expect(r.stderr).not.toContain("chore/24-here");
    expect(git(main, "branch", "--show-current")).toBe("chore/24-here");
  });
});
