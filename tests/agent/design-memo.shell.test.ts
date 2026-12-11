/**
 * 重い判断（依存の追加・新しいテーブル・新しい層）を含む PR を、設計メモへのリンク無しでは作らせない判定
 * （.claude/hooks/checks/design-memo.ts）を、一時リポジトリで確かめる。
 *
 * **このリポジトリ自身には当てない。** 判定は比べる先（origin/main）からの差分を git で読むので、
 * 毎回、一時ディレクトリに main と作業ブランチを作って回す。gh は起こさない（PR を作る前に止まるかだけを見る）。
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { decide } from "../../.claude/hooks/pre-tool-use.ts";
import { CHILD_TIMEOUT_MS, childEnv } from "../lib/child-env.ts";

const ID = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
const roots: string[] = [];
const LINK = "https://github.com/example/app/issues/1#issuecomment-123";
const BASE_PACKAGE = JSON.stringify({ dependencies: { hono: "1" }, devDependencies: { vitest: "1" } });

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", args, { cwd, env: childEnv(ID), encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function write(root: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}

/** main（origin/main）に土台を置き、作業ブランチで `change` を足した一時リポジトリ。 */
function repo(change: Record<string, string>, opts: { origin?: boolean } = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "design-memo-")));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  write(root, {
    "package.json": BASE_PACKAGE,
    "src/lib/time.ts": "export const x = 1;\n",
    "drizzle/0000_init.sql": "CREATE TABLE members (id text);\n",
  });
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "init");
  if (opts.origin !== false) git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(root, "checkout", "-q", "-b", "feat/1-x");
  write(root, change);
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "change");
  return root;
}

const create = (root: string, command = `gh pr create --title x --body "概要"`) =>
  decide({ tool_name: "Bash", tool_input: { command }, cwd: root });

const HEAVY: readonly [string, Record<string, string>, RegExp][] = [
  [
    "依存の追加",
    { "package.json": JSON.stringify({ dependencies: { hono: "1", zod: "4" }, devDependencies: { vitest: "1" } }) },
    /依存の追加: zod/,
  ],
  [
    "開発用の依存の追加",
    { "package.json": JSON.stringify({ dependencies: { hono: "1" }, devDependencies: { vitest: "1", k6: "1" } }) },
    /依存の追加: k6/,
  ],
  [
    "マイグレーションの CREATE TABLE",
    { "drizzle/0001_orders.sql": "create table orders (id text);\n" },
    /drizzle\/0001/,
  ],
  ["Drizzle のスキーマ", { "src/lib/schema.ts": 'export const t = pgTable("t", {});\n' }, /新しいテーブル/],
  ["src/ 直下の新しいディレクトリ", { "src/db/index.ts": "export {};\n" }, /新しい層: src\/db\//],
];

describe("設計メモの関門（重い判断の PR）", () => {
  it.each(HEAVY)("%s: リンクが無ければ止める", async (_, change, what) => {
    const reason = await create(repo(change));
    expect(reason).toMatch(what);
    expect(reason).toMatch(/## 設計メモ/);
    expect(reason).toMatch(/#issuecomment-/);
  });

  it.each(HEAVY)("%s: 本文に issue コメントへのリンクがあれば通す", async (_, change) => {
    expect(await create(repo(change), `gh pr create --title x --body "設計メモ: ${LINK}"`)).toBeUndefined();
  });

  it("本文の渡し方（直書き・ファイル・標準入力・$(cat <<EOF)）を全部読む", async () => {
    const root = repo({ "src/db/index.ts": "export {};\n" });
    write(root, { "body.md": `## 設計メモ\n\n${LINK}\n` });
    for (const command of [
      `gh pr create --title x --body "${LINK}"`,
      "gh pr create --title x --body-file body.md",
      `gh pr create --title x -F ${join(root, "body.md")}`,
      `gh pr create --title x --body-file - <<'EOF'\n${LINK}\nEOF`,
      `gh pr create --title x --body "$(cat <<'EOF'\n## 設計メモ\n${LINK}\nEOF\n)"`,
    ]) {
      expect(await create(root, command), command).toBeUndefined();
    }
    expect(await create(root, "gh pr create --title x --body-file missing.md")).toMatch(/新しい層/);
    expect(await create(root, `cd "${root}" && gh pr create --title x --body "x"`)).toMatch(/新しい層/);
  });

  it.each([
    ["既存のディレクトリへのファイルの追加", { "src/lib/money.ts": "export const y = 1;\n" }],
    [
      "依存の版だけを上げた",
      { "package.json": JSON.stringify({ dependencies: { hono: "2" }, devDependencies: { vitest: "2" } }) },
    ],
    ["依存を外した", { "package.json": JSON.stringify({ dependencies: { hono: "1" } }) }],
    ["テストの中の pgTable(", { "src/lib/schema.test.ts": 'const t = pgTable("t", {});\n' }],
    ["src/ の外の .ts に書いた CREATE TABLE", { "scripts/seed.ts": 'const sql = "CREATE TABLE x";\n' }],
    ["docs だけ", { "docs/a.md": "CREATE TABLE と pgTable( の説明\n" }],
  ])("当たらない差分（%s）は黙って通す", async (_, change) => {
    expect(await create(repo(change))).toBeUndefined();
  });

  it("判定できないときは素通りする", async () => {
    const heavy = { "src/db/index.ts": "export {};\n" };
    // 比べる先（origin/main も --base のブランチも）が無い。
    expect(
      await create(repo(heavy, { origin: false }), "gh pr create --base release --title x --body x"),
    ).toBeUndefined();
    // 別のリポジトリへ出す。
    expect(await create(repo(heavy), "gh pr create -R example/other --title x --body x")).toBeUndefined();
    // git の外。
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "design-memo-out-")));
    roots.push(outside);
    expect(await create(outside)).toBeUndefined();
  });

  it("比べる先が無くても、ローカルの --base のブランチがあればそれと比べる", async () => {
    expect(await create(repo({ "src/db/index.ts": "export {};\n" }, { origin: false }))).toMatch(/新しい層/);
  });

  it("PR の作成でなければ見ない", async () => {
    const root = repo({ "src/db/index.ts": "export {};\n" });
    for (const command of ["gh pr view", "gh pr edit 1 --body x", "git push -u origin HEAD"]) {
      expect(await create(root, command), command).toBeUndefined();
    }
  });
});
