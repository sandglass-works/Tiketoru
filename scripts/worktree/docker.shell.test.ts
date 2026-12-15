/** Compose の片づけ。Git は一時リポジトリ、Docker は fixtures/docker で呼び出しを記録する。 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { cli, fixture, git, SLOW, wtPath } from "./fixture.ts";

const rows = (...data: unknown[][]) => data.map((row) => JSON.stringify(row)).join("\n");

// 初期コミットだけを使い回す。各ケースの Git 登録・実行記録・作業場所は別々にする。
let template: ReturnType<typeof fixture>;
beforeAll(() => {
  template = fixture();
  const { main, base } = template;
  writeFileSync(join(main, "compose.yaml"), "services: {}\n");
  git(main, "add", "compose.yaml");
  git(main, "commit", "-qm", "compose");
  // このテストでは全ての作業場所が空いている。実プロセスとの競合は remove.shell.test.ts で確かめる。
  writeFileSync(join(base, "lsof"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return () => rmSync(base, { recursive: true, force: true });
});

function setup() {
  const base = mkdtempSync(join(template.base, "case-"));
  const main = join(base, "app");
  git(base, "clone", "-q", template.main, main);
  const file = join(base, "calls");
  writeFileSync(file, "");
  const calls = () => readFileSync(file, "utf8");
  const changes = () =>
    calls()
      .split("\n")
      .filter((line) => / (?:compose down|\w+ rm) /.test(line));
  const env = { WT_DOCKER_LOG: file, PATH: [template.base, process.env.PATH].join(delimiter) };
  const path = wtPath(main, "12-done");
  return { main, path, env, calls, changes };
}

describe("worktree 専用の Docker 資源", SLOW, () => {
  function linked() {
    const test = setup();
    const { main, path } = test;
    git(main, "worktree", "add", "-q", "--detach", path);
    return { ...test, env: { ...test.env, WT_CONTAINERS: rows(["12-done", "abc", path]) } };
  }

  it("削除できる worktree の中でだけ、Git より先に compose down する", () => {
    const { main, path, env, calls, changes } = linked();
    expect(cli(main, ["rm", main], env).status).not.toBe(0);
    writeFileSync(join(path, "README.md"), "changed");
    expect(cli(main, ["rm", path], env).status).not.toBe(0);
    git(path, "restore", "README.md");
    git(main, "worktree", "lock", path);
    expect(cli(main, ["rm", path], env).status).not.toBe(0);
    git(main, "worktree", "unlock", path);
    expect(calls()).toBe("");
    const result = cli(main, ["rm", path], {
      ...env,
      COMPOSE_PROJECT_NAME: "app",
      COMPOSE_FILE: join(main, "compose.yaml"),
    });
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("Docker の分が残った");
    expect(changes()).toEqual([`${path} compose down --rmi local -v --remove-orphans`]);
    expect(existsSync(path)).toBe(false);
  });

  it.each(["rm", "prune"])("Docker 停止中でも %s は Git の片づけを続ける", (command) => {
    const { main, path, env } = linked();
    const args = command === "prune" ? ["prune", "--no-fetch"] : ["rm", path];
    const result = cli(main, args, { ...env, WT_DOCKER_OFF: "1" });
    expect(result.stderr).toContain("Docker の分が残った");
    expect(result.status).toBe(0);
    expect(existsSync(path)).toBe(false);
  });

  it("別の場所で同じプロジェクト名が使われていたら down しない", () => {
    const { main, path, env, changes } = linked();
    const result = cli(main, ["rm", path], {
      ...env,
      WT_CONTAINERS: rows(["12-done", "abc", path], ["12-done", "def", main]),
    });
    expect(result.stderr).toContain("Docker の分が残った");
    expect(changes()).toEqual([]);
  });

  it("コンテナが無くボリュームだけ残っていたら、同じ名前でも消さない", () => {
    const { main, path, env, changes } = linked();
    const result = cli(main, ["rm", path], { ...env, WT_CONTAINERS: "", WT_VOLUMES: "12-done_pg17" });
    expect(result.stderr).toContain("持ち主が分からない");
    expect(result.status).toBe(0);
    expect(changes()).toEqual([]);
  });

  it("別リポジトリの worktree をパスで渡しても Git と Compose の両方を残す", () => {
    const { path, env, calls } = linked();
    expect(cli(template.main, ["rm", path], env).status).not.toBe(0);
    expect(calls()).toBe("");
    expect(existsSync(path)).toBe(true);
  });

  it("場所だけが消えた worktree も dry-run でき、ロック中は残す", () => {
    const { main, path, env, changes } = setup();
    git(main, "worktree", "add", "-q", "--detach", path);
    git(main, "worktree", "lock", path);
    renameSync(path, wtPath(main, "moved"));
    const data = { ...env, WT_CONTAINERS: rows(["12-done", "abc", path]) };
    expect(cli(main, ["prune", "--no-fetch"], data).status).toBe(0);
    expect(changes()).toEqual([]);
    git(main, "worktree", "unlock", path);
    const dry = cli(main, ["prune", "--no-fetch", "--dry-run"], data);
    expect(dry.status).toBe(0);
    expect(dry.stderr).toMatch(/消す予定.*Docker 12-done/);
    expect(changes()).toEqual([]);
  });

  it("削除済みの場所に属するプロジェクトだけを選ぶ。dry-run は一覧だけで、持ち主不明は実行時も残す", () => {
    const { main, path, env, calls, changes } = setup();
    mkdirSync(wtPath(main, "live"), { recursive: true });
    symlinkSync(path, wtPath(main, "link"));
    const foreign = `${main}/.claude/worktrees-other`;
    const data = {
      ...env,
      WT_CONTAINERS: rows(
        ["12-done", "abc", path],
        ["12-done", "def", path],
        ["live", "aaa", wtPath(main, "live")],
        ["link", "bbb", wtPath(main, "link")],
        ["app", "ccc", main],
        ["other", "ddd", `${foreign}/other`],
        ["mix", "eee", wtPath(main, "mix")],
        ["mix", "fff", `${foreign}/mix`],
        ["unknown", "abc1", ""],
        ["bad", "abc2", wtPath(main, "x") + "/../../bad"],
      ),
      WT_VOLUMES: rows(
        ["12-done", "12-done_pg17"],
        ["alone", "alone_pg17"],
        ["other", "other_pg17"],
        ["mix", "mix_pg17"],
      ),
      WT_IMAGE_IDS: "111\n222\n333",
      WT_IMAGES: rows(
        ["12-done", "111", ["12-done-web:latest"]],
        ["12-done", "222", ["shared:latest"]],
        ["alone", "333", ["alone-api:latest"]],
      ),
    };
    const dry = cli(main, ["prune", "--no-fetch", "--dry-run"], data);
    expect(dry.status).toBe(0);
    expect(dry.stderr).toMatch(/消す予定.*12-done/);
    expect(dry.stderr).toContain("12-done_pg17");
    expect(dry.stderr).toMatch(/残す.*alone_pg17/);
    expect(dry.stderr).toMatch(/残す.*unknown/);
    expect(dry.stderr).not.toMatch(/消す予定.*(live|link|app |other|mix|unknown|bad|alone)/);
    expect(changes()).toEqual([]);
    expect(calls()).toMatch(/container ls -a .*com\.docker\.compose\.project\.working_dir/);
    expect(calls()).toContain("volume ls --filter label=com.docker.compose.project");
    expect(calls()).toMatch(/image ls .*--filter label=com\.docker\.compose\.project/);
    const result = cli(main, ["prune", "--no-fetch"], data);
    expect(result.status).toBe(0);
    expect(result.stderr).toMatch(/残す.*alone_pg17/);
    expect(
      changes()
        .map((line) => line.slice(main.length + 1))
        .sort(),
    ).toEqual(["container rm -f abc def", "image rm --no-prune 111", "volume rm 12-done_pg17"]);
  });
});
