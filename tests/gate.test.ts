/**
 * 品質ゲートの形を固定する。中身は scripts/gate.sh の1本で、CI・push の前・`pnpm gate` がそれを呼ぶこと。
 * 工程・順番・最初の検査が抜けても、ゲートは「通った」と言うだけで何も鳴らないので、字面で見る。
 */
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { sourceTexts } from "./lib/sources.ts";

/** ゲートが回す工程（package.json の script 名）。CI の必須チェックはこれを回す `pnpm gate` の1本。 */
const GATE_STEPS = [
  "typecheck",
  "lint",
  "build",
  "deploy:check",
  "browser:install",
  "test",
  "format:check",
  "duplicates",
  "unused",
  "audit:prod",
  "test:shell",
] as const;

/** 生成物を書く工程と読む工程。1つのレーンで、この順に直列で回す。 */
const SERIAL = [
  ["typecheck", "lint", "build", "deploy:check"],
  ["browser:install", "test"],
] as const;

const read = (rel: string): string => {
  const text = sourceTexts({ roots: [rel] })[0]?.text;
  if (text === undefined) throw new Error(`${rel} が無い`);
  return text;
};

/** シェルの行頭のコメントを空行にする（行番号を保つ）。 */
const withoutComments = (sh: string) => sh.replace(/^\s*#.*$/gm, "");

/** ゲートのスクリプトの決まりを破った点を並べる。 */
function gateViolations(script: string, scripts: Readonly<Record<string, string>>): string[] {
  const code = withoutComments(script);
  const out: string[] = [];
  const steps = [...code.matchAll(/^\s*step\s+(\S+)\s+pnpm run (\S+)/gm)].map((m) => ({
    name: m[1] ?? "",
    script: m[2] ?? "",
    at: m.index,
  }));
  for (const name of GATE_STEPS) {
    const found = steps.find((s) => s.name === name);
    if (found === undefined) out.push(`工程 ${name} を回していない（step ${name} pnpm run ${name}）`);
    else if (found.script !== name) out.push(`工程 ${name} が別の script（${found.script}）を回している`);
    if (scripts[name] === undefined) out.push(`package.json に script ${name} が無い`);
  }
  if (/^\s*step\s*\(\)/m.test(code)) out.push("自前の step を持っている（scripts/lib/gate-step.sh を読む）");
  if (!code.includes('. "$ROOT/scripts/lib/gate-step.sh"')) out.push("scripts/lib/gate-step.sh を読んでいない");

  const firstStep = Math.min(...steps.map((s) => s.at));
  const before = (needle: string) => {
    const at = code.indexOf(needle);
    return at >= 0 && at < firstStep;
  };
  if (!before("want_node=$(")) out.push("Node のメジャー版を工程より前に確かめていない");
  if (!before("unset $(git rev-parse --local-env-vars)"))
    out.push("git のリポジトリ指定の env を工程より前に外していない");

  for (const lane of SERIAL) {
    const at = lane.map((n) => steps.find((s) => s.name === n)?.at ?? -1);
    const inOrder = at.every((pos, i) => pos >= 0 && (i === 0 || pos > (at[i - 1] ?? Infinity)));
    const first = at[0] ?? -1;
    const last = at[at.length - 1] ?? -1;
    if (!inOrder || code.slice(first, last).includes("&\n")) {
      out.push(`${lane.join(" → ")} を1つのレーンで直列に回していない`);
    }
  }
  return out;
}

describe("品質ゲート", () => {
  const gate = read("scripts/gate.sh");
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };

  it("走査が空振りしていない", () => {
    expect(gateViolations(gate, pkg.scripts)).toEqual([]);
    const broken = gate
      .replace("step lint pnpm run lint", "step lint pnpm run lint:fast")
      .replace(/^\s*step format:check .*$/m, "")
      .replace("unset $(git rev-parse --local-env-vars)", "");
    expect(gateViolations(broken, pkg.scripts)).toEqual([
      "工程 lint が別の script（lint:fast）を回している",
      "工程 format:check を回していない（step format:check pnpm run format:check）",
      "git のリポジトリ指定の env を工程より前に外していない",
    ]);
    const ownStep = `step() { :; }\n${gate}`.replace('. "$ROOT/scripts/lib/gate-step.sh"', "");
    expect(gateViolations(ownStep, pkg.scripts)).toEqual([
      "自前の step を持っている（scripts/lib/gate-step.sh を読む）",
      "scripts/lib/gate-step.sh を読んでいない",
    ]);
    const splitLane = gate.replace(
      "  step lint pnpm run lint || rc=1\n",
      "  exit $rc\n) </dev/null &\n(\n  step lint pnpm run lint || rc=1\n",
    );
    expect(gateViolations(splitLane, pkg.scripts)).toEqual([
      "typecheck → lint → build → deploy:check を1つのレーンで直列に回していない",
    ]);
  });

  it("scripts/gate.sh が全工程を回し、最初に Node の版と git の env を片付ける", () => {
    expect(gateViolations(gate, pkg.scripts), "scripts/gate.sh の冒頭のレーンの表に合わせて直す").toEqual([]);
  });

  it("本番依存の high 以上と監査先の障害をゲートの失敗にする", () => {
    expect(pkg.scripts["audit:prod"]).toBe("pnpm audit --prod --audit-level high");
    expect(withoutComments(gate)).toMatch(/^ *step audit:prod pnpm run audit:prod \|\| rc=1$/m);
    const config = parse(read("pnpm-workspace.yaml")) as Record<string, unknown>;
    for (const key of ["minimumReleaseAgeExclude", "auditConfig", "ignoreRegistryErrors"]) {
      expect(config).not.toHaveProperty(key);
    }
  });

  it("ゲートは本番ビルドの生成物で dry-run だけを実行する", () => {
    expect(pkg.scripts["build"]).toBe("cf build --mode production");
    expect(pkg.scripts["deploy:check"]).toBe("cf deploy --prebuilt --dry-run");
  });

  it("CI・push の前・pnpm gate が同じスクリプトを呼ぶ", () => {
    expect(pkg.scripts["gate"]).toBe("bash scripts/gate.sh");
    expect(withoutComments(read(".husky/pre-push"))).toMatch(/^bash scripts\/gate\.sh$/m);
    const ci = parse(read(".github/workflows/ci.yml")) as {
      jobs: { "quality-gate": { steps: { run?: string; env?: Record<string, string> }[] } };
    };
    const gate = ci.jobs["quality-gate"].steps.find((s) => s.run?.trim() === "pnpm gate");
    expect(gate?.env?.["VITEST_DB"]).toBe("1");
  });

  it("pre-commit は公開の見張りと lint-staged（自動修正と整形）だけを回す", () => {
    const commands = withoutComments(read(".husky/pre-commit"))
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "");
    expect(commands).toEqual(['. "$(dirname "$0")/lib.sh"', "public_guard staged", "lint-staged"]);
  });
});
