/**
 * 品質ゲートの工程を回す部品（scripts/lib/gate-step.sh）の振る舞い。レーンは失敗を `|| rc=1` で集めるので、
 * step が呼ぶ側の変数を書き換えると、前の工程の失敗が消えて「通過」になる。
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { CHILD_TIMEOUT_MS, childEnv } from "./lib/child-env.ts";
import { REPO_ROOT } from "./lib/sources.ts";

const STEP = join(REPO_ROOT, "scripts/lib/gate-step.sh");
let logdir: string;

beforeEach(() => {
  logdir = mkdtempSync(join(tmpdir(), "gate-step-"));
});
afterEach(() => {
  rmSync(logdir, { recursive: true, force: true });
});

function lane(body: string) {
  return spawnSync(
    "bash",
    ["-c", `set -uo pipefail\nLOGDIR=${JSON.stringify(logdir)}\n. ${JSON.stringify(STEP)}\n${body}`],
    {
      encoding: "utf8",
      env: childEnv(),
      timeout: CHILD_TIMEOUT_MS,
    },
  );
}

it("前の工程が落ちて最後の工程が通るレーンは、0 以外で終わる", () => {
  const r = lane("rc=0\nstep first false || rc=1\nstep last true || rc=1\nexit $rc");
  expect(r.status).toBe(1);
  expect(r.stdout).toMatch(/✘ first/);
  expect(r.stdout).toMatch(/✔ last/);
});

it("step は呼ぶ側の変数（rc・name・step_name 以外の名前）を書き換えない", () => {
  const r = lane('rc=7; name=keep; start=s; sec=t\nstep x false || true\nstep y true\necho "$rc $name $start $sec"');
  expect(r.stdout.trim().split("\n").at(-1)).toBe("7 keep s t");
});

it("工程ごとにログと終了コードを残す", () => {
  lane("step out sh -c 'echo hello; exit 3' || true");
  expect(readFileSync(join(logdir, "out.log"), "utf8")).toBe("hello\n");
  expect(readFileSync(join(logdir, "out.rc"), "utf8").trim()).toBe("3");
});

it.each([0, 3])("工程が終了コード %i のときも所要時間の要約を表示する", (status) => {
  const r = lane(`step test sh -c 'echo "wt:new 残り 3500ms" >"$GATE_TIMING_FILE"; echo detail; exit ${status}'`);
  expect(r.status).toBe(status);
  expect(r.stdout).toContain("wt:new 残り 3500ms");
  expect(r.stdout).not.toContain("detail");
});
