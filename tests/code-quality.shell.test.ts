import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CHILD_TIMEOUT_MS, childEnv } from "./lib/child-env.ts";
import { REPO_ROOT, sourceTexts } from "./lib/sources.ts";

const pkg = JSON.parse(sourceTexts({ roots: ["package.json"] })[0]?.text ?? "{}") as {
  scripts: { duplicates: string; unused: string };
};
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "quality-checks-"));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function run(command: string, timeout = CHILD_TIMEOUT_MS) {
  const result = spawnSync("sh", ["-c", command], {
    cwd: root,
    env: childEnv({ PATH: [join(REPO_ROOT, "node_modules/.bin"), process.env.PATH].join(delimiter) }),
    encoding: "utf8",
    timeout,
  });
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr };
}

it("pnpm が公開後7日分の待機時間を分単位で読む", () => {
  const age = execFileSync("pnpm", ["-s", "config", "get", "minimumReleaseAge"], {
    cwd: REPO_ROOT,
    env: childEnv(),
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
  });
  expect(age.trim()).toBe(String(7 * 24 * 60));
});

it("重複の基準線に載る組は通し、同じ行数でも別の重複に変われば落とす", () => {
  copyFileSync(join(REPO_ROOT, ".jscpd.json"), join(root, ".jscpd.json"));
  const duplicate = (name: string) => {
    const body = Array.from({ length: 15 }, (_, i) => `${name}.push(${i});`).join("\n");
    for (const path of ["first.ts", "second.tsx"]) writeFileSync(join(root, path), body);
  };
  duplicate("before");
  const baseline = run("jscpd --update-baseline .");
  expect(baseline.status, baseline.output).toBe(0);
  const existing = run(pkg.scripts.duplicates);
  expect(existing.status, existing.output).toBe(0);
  duplicate("after");
  const added = run(pkg.scripts.duplicates);
  expect(added.status, added.output).toBe(1);
  expect(added.output).toContain("first.ts");
  expect(added.output).toContain("second.tsx");
});

// #56 では終了コード 0 と 1 を確かめる2回の起動に、手元で418ms、キューで6091ms（約15倍）かかった。
// 1回ずつに分け、片方に時間が偏っても2回の合計を超える8秒まで子を待つ。親は準備と検証を含めて10秒。
describe("Knip", { timeout: 10_000 }, () => {
  const code = 'import { value } from "../used.ts"; console.log(value);';
  const knip = () => run(pkg.scripts.unused, 8_000);
  beforeEach(() => {
    copyFileSync(join(REPO_ROOT, "knip.jsonc"), join(root, "knip.jsonc"));
    mkdirSync(join(root, "src/worker"), { recursive: true });
    writeFileSync(join(root, "src/used.ts"), "export const value = 1;");
  });

  it("使う export を通す", () => {
    writeFileSync(join(root, "package.json"), "{}");
    writeFileSync(join(root, "src/worker/index.ts"), code);
    const used = knip();
    expect(used.status, used.output).toBe(0);
  });

  it("入口の未使用 export・到達しないファイル・未使用の依存を報告する", () => {
    writeFileSync(join(root, "src/worker/index.ts"), code + "export const unusedValue = 1;");
    writeFileSync(join(root, "src/orphan.ts"), "export const orphan = 1;");
    writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { "unused-package": "1.0.0" } }));
    const unused = knip();
    expect(unused.status, unused.output).toBe(1);
    for (const name of ["unusedValue", "src/orphan.ts", "unused-package"]) expect(unused.output).toContain(name);
  });
});
