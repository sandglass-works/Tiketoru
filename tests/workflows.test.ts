/**
 * GitHub Actions のワークフローと composite action を、書き方の事故で落とす走査テスト。
 *
 * ワークフローは式の書き方ひとつで「止める側のチェックが通る」「全部の PR が0秒で赤」になるので、コードと同じくテストで守る。
 * 決まりと理由（.github/workflows/ci.yml の冒頭・docs/github-settings.md）:
 *
 * - 式（`${{ … }}`）を `run:` に直に埋め込まない。式はシェルが動く前のテキスト置換なので、ブランチ名や PR の本文に入れた
 *   メタ文字がコマンドとして動く。`env:` で渡す。
 * - 式の中の文字列はシングルクォートだけ。ダブルクォートはワークフローがコンパイルできず、`on:` の絞り込みごと無効になる。
 * - 版を書かない。Node と pnpm はリポジトリの真実源（devEngines.runtime・packageManager）から入れる。`setup-node` を使わない。
 *   外の action は commit SHA で固定する（タグは付け替えられる）。
 * - 全ジョブに `timeout-minutes`（既定の360分のハングを続けない）。`permissions` を書く。`pull_request_target` を使わない
 *   （外から来た PR のコードを書き込み権限つきで動かさない）。
 * - PR で回すワークフローは、draft を飛ばしてレビュー可能にしたとき（ready_for_review）に回し、同じ PR の古い実行を止める。
 * - ジョブを割ったら、まとめ役 `quality-gate` が `needs` に全ジョブを持ち、`if: always()` で全結果が success と等しいかを見る
 *   （書き漏らすと、そのジョブが赤でもゲートは緑。`always()` が無いと依存が落ちたとき skipped になり、成功として扱われる）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { readExpectations } from "../scripts/github-settings/compare.ts";
import { REPO_ROOT, trackedTextFiles } from "./lib/sources.ts";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const recs = (v: unknown): Rec[] => (Array.isArray(v) ? v.filter(isRec) : []);
const strings = (v: unknown): string[] =>
  typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** 必須チェックにしているまとめ役のジョブ（docs/github-settings.md）。 */
export const GATE_JOB = "quality-gate";

const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const ACTION = /^\.github\/actions\/.+\/action\.ya?ml$/;
/** 外の action は `owner/repo(/path)@<40桁の SHA>`。ローカルの `./` と、digest で固定した `docker://` は通す。 */
const PINNED_USES = /^(\.\/|docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$|[\w.-]+\/[\w./-]+@[0-9a-f]{40}$)/;
const DRAFT_SKIP = /!\s*github\.event\.pull_request\.draft\b|\bgithub\.event\.pull_request\.draft\s*==\s*false\b/;

/** `on:` の書き方（文字列・配列・表）から、イベント名と設定を取り出す。 */
function triggers(on: unknown): Map<string, Rec> {
  if (isRec(on)) return new Map(Object.entries(on).map(([k, v]) => [k, isRec(v) ? v : {}]));
  return new Map(strings(on).map((k) => [k, {}]));
}

/** ステップ1つの違反。ワークフローと composite action で共通。 */
function stepViolations(where: string, step: Rec): string[] {
  const out: string[] = [];
  const run = step["run"];
  if (typeof run === "string" && run.includes("${{")) {
    out.push(`${where}: run: に式を直に埋め込んでいる（env: で渡す）`);
  }
  const uses = step["uses"];
  if (typeof uses === "string") {
    if (!PINNED_USES.test(uses)) out.push(`${where}: ${uses} を commit SHA で固定していない`);
    if (/^actions\/setup-node@/.test(uses))
      out.push(`${where}: setup-node で Node を入れている（devEngines.runtime から入れる）`);
    const inputs = isRec(step["with"]) ? Object.keys(step["with"]) : [];
    for (const key of inputs) {
      if (/-version(-file)?$/.test(key) || (key === "version" && /setup/.test(uses))) {
        out.push(`${where}: ${uses} に版（${key}）を書いている（リポジトリの真実源から入れる）`);
      }
    }
  }
  return out;
}

/** `if:` の中のダブルクォート（`${{ }}` で囲まない書き方は、下の本文の走査では拾えない）。 */
function ifViolations(where: string, cond: unknown): string[] {
  return typeof cond === "string" && cond.includes('"') ? [`${where}: if: の式にダブルクォートがある`] : [];
}

/** まとめ役の形。ジョブが1本なら要らない。 */
function gateViolations(rel: string, jobs: Rec): string[] {
  const ids = Object.keys(jobs);
  if (ids.length < 2) return [];
  const gate = jobs[GATE_JOB];
  if (!isRec(gate)) return [`${rel}: ジョブが複数あるのにまとめ役 ${GATE_JOB} が無い`];
  const out: string[] = [];
  const needs = strings(gate["needs"]);
  const missing = ids.filter((id) => id !== GATE_JOB && !needs.includes(id));
  if (missing.length > 0) out.push(`${rel}: ${GATE_JOB} の needs に無いジョブ: ${missing.join(", ")}`);
  if (typeof gate["if"] !== "string" || !gate["if"].includes("always()")) {
    out.push(`${rel}: ${GATE_JOB} に if: always() が無い（依存が落ちると skipped になり、成功として扱われる）`);
  }
  const checksResults = recs(gate["steps"]).some((s) => {
    const env = isRec(s["env"]) ? Object.values(s["env"]).map(String) : [];
    return (
      env.some((v) => v.includes("needs.*.result")) && typeof s["run"] === "string" && s["run"].includes("success")
    );
  });
  if (!checksResults) out.push(`${rel}: ${GATE_JOB} が needs.*.result を env で受けて success と比べていない`);
  return out;
}

function workflowFileViolations(rel: string, doc: Rec): string[] {
  const out: string[] = [];
  const events = triggers(doc["on"]);
  if (events.has("pull_request_target")) out.push(`${rel}: pull_request_target を使っている`);
  if (!("permissions" in doc)) out.push(`${rel}: permissions を書いていない（要る分だけ書く）`);

  const pr = events.get("pull_request");
  const concurrency = isRec(doc["concurrency"]) ? doc["concurrency"] : undefined;
  if (pr !== undefined) {
    if (!strings(pr["types"]).includes("ready_for_review")) {
      out.push(`${rel}: pull_request の types に ready_for_review が無い（draft から切り替えたときに回らない）`);
    }
    if (concurrency?.["cancel-in-progress"] !== true) {
      out.push(`${rel}: concurrency で同じ PR の古い実行を止めていない`);
    }
  }
  if (events.has("merge_group") && !String(concurrency?.["group"] ?? "").includes("github.ref")) {
    out.push(
      `${rel}: concurrency の group に github.ref が無い（merge_group では PR 番号が空で、全部のキューが1群になる）`,
    );
  }

  const jobs = isRec(doc["jobs"]) ? doc["jobs"] : {};
  if (Object.keys(jobs).length === 0) out.push(`${rel}: jobs が読めない`);
  for (const [id, job] of Object.entries(jobs)) {
    if (!isRec(job)) continue;
    const where = `${rel} の ${id}`;
    if (typeof job["timeout-minutes"] !== "number" && typeof job["uses"] !== "string") {
      out.push(`${where}: timeout-minutes が無い`);
    }
    if (pr !== undefined && (typeof job["if"] !== "string" || !DRAFT_SKIP.test(job["if"]))) {
      out.push(`${where}: draft の PR を飛ばす if が無い`);
    }
    out.push(...ifViolations(where, job["if"]));
    recs(job["steps"]).forEach((step, i) => {
      const at = `${where} の steps[${i}]`;
      out.push(...stepViolations(at, step), ...ifViolations(at, step["if"]));
    });
  }
  out.push(...gateViolations(rel, jobs));
  return out;
}

/** ワークフロー・composite action 1つの違反を並べる。対象外のパスは空。 */
export function workflowViolations(rel: string, text: string): string[] {
  const isWorkflow = WORKFLOW.test(rel);
  if (!isWorkflow && !ACTION.test(rel)) return [];
  const out: string[] = [];
  for (const [, inner] of text.matchAll(/\$\{\{([\s\S]*?)\}\}/g)) {
    if (inner?.includes('"')) out.push(`${rel}: 式の中にダブルクォートがある: \${{${inner}}}`);
  }
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (error) {
    return [...out, `${rel}: YAML として読めない: ${String(error)}`];
  }
  if (!isRec(doc)) return [...out, `${rel}: 中身が表でない`];
  if (isWorkflow) return [...out, ...workflowFileViolations(rel, doc)];
  const runs = isRec(doc["runs"]) ? doc["runs"] : {};
  recs(runs["steps"]).forEach((step, i) => {
    const at = `${rel} の steps[${i}]`;
    out.push(...stepViolations(at, step), ...ifViolations(at, step["if"]));
  });
  return out;
}

const SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1";

/** 決まりを全部守った最小のワークフロー（ジョブを割った形）。 */
const GOOD = `
on:
  pull_request:
    types: [opened, synchronize, ready_for_review]
  merge_group:
concurrency:
  group: ci-\${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true
permissions:
  contents: read
jobs:
  test:
    if: \${{ !github.event.pull_request.draft }}
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@${SHA} # v7
      - uses: ./.github/actions/setup
      - env:
          HEAD_REF: \${{ github.head_ref }}
        run: echo "$HEAD_REF"
  quality-gate:
    needs: [test]
    if: always() && github.event.pull_request.draft == false
    timeout-minutes: 5
    steps:
      - env:
          RESULTS: \${{ join(needs.*.result, ' ') }}
        run: for r in $RESULTS; do [ "$r" = success ] || exit 1; done
`;

/** わざと置いた違反。1つ1つが上の決まりのどれかに当たる。 */
const BAD = `
on:
  pull_request:
    types: [opened]
  pull_request_target:
  merge_group:
concurrency:
  group: ci-\${{ github.event.pull_request.number }}
jobs:
  lint:
    if: github.event_name == "pull_request"
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@${SHA}
        with:
          node-version: 24
      - uses: pnpm/action-setup@${SHA}
        with:
          version: 10
      - run: echo \${{ github.head_ref }}
      - if: \${{ github.actor != "bot" }}
        run: echo ok
  test:
    if: \${{ !github.event.pull_request.draft }}
    timeout-minutes: 10
    steps: [{ run: "true" }]
  quality-gate:
    needs: [lint]
    if: \${{ !github.event.pull_request.draft }}
    timeout-minutes: 5
    steps:
      - run: echo \${{ join(needs.*.result, ' ') }}
`;

describe("ワークフローの走査", () => {
  const files = trackedTextFiles().filter(({ rel }) => WORKFLOW.test(rel) || ACTION.test(rel));

  it("走査が空振りしていない", () => {
    expect(files.map((f) => f.rel)).toEqual(
      expect.arrayContaining([".github/workflows/ci.yml", ".github/actions/setup/action.yml"]),
    );
    expect(workflowViolations(".github/workflows/good.yml", GOOD)).toEqual([]);
    expect(workflowViolations("docs/ci.yml", BAD)).toEqual([]);
  });

  it("わざと置いた違反を全部拾う", () => {
    const found = workflowViolations(".github/workflows/bad.yml", BAD);
    const expected = [
      "式の中にダブルクォートがある: ${{ github.actor",
      "pull_request_target を使っている",
      "permissions を書いていない",
      "types に ready_for_review が無い",
      "同じ PR の古い実行を止めていない",
      "group に github.ref が無い",
      "lint: timeout-minutes が無い",
      "lint: draft の PR を飛ばす if が無い",
      "lint: if: の式にダブルクォートがある",
      "actions/checkout@v4 を commit SHA で固定していない",
      "setup-node で Node を入れている",
      "に版（node-version）を書いている",
      "に版（version）を書いている",
      "lint の steps[3]: run: に式を直に埋め込んでいる",
      "lint の steps[4]: if: の式にダブルクォートがある",
      "quality-gate の steps[0]: run: に式を直に埋め込んでいる",
      "ジョブ: test",
      "quality-gate に if: always() が無い",
      "success と比べていない",
    ];
    for (const part of expected) expect(found, part).toContainEqual(expect.stringContaining(part));
    expect(found).toHaveLength(expected.length);
    const action = `runs:\n  using: composite\n  steps:\n    - shell: bash\n      run: echo \${{ inputs.x }}\n    - uses: actions/cache@v4\n`;
    expect(workflowViolations(".github/actions/a/action.yml", action)).toEqual([
      ".github/actions/a/action.yml の steps[0]: run: に式を直に埋め込んでいる（env: で渡す）",
      ".github/actions/a/action.yml の steps[1]: actions/cache@v4 を commit SHA で固定していない",
    ]);
    expect(workflowViolations(".github/workflows/x.yml", "on: [push\n")).toEqual([
      expect.stringContaining("YAML として読めない"),
    ]);
  });

  it.each(files.map((f) => [f.rel, f.text] as const))("%s が決まりを守っている", (rel, text) => {
    expect(workflowViolations(rel, text)).toEqual([]);
  });
});

describe("CI（.github/workflows/ci.yml）", () => {
  const ci = trackedTextFiles().find((f) => f.rel === ".github/workflows/ci.yml");
  const doc: unknown = ci === undefined ? undefined : parse(ci.text);
  const events = triggers(isRec(doc) ? doc["on"] : undefined);

  it("main を向く PR と merge queue で回し、main への push では回さない", () => {
    expect(strings(events.get("pull_request")?.["branches"])).toEqual(["main"]);
    expect([...events.keys()].sort()).toEqual(["merge_group", "pull_request"]);
  });

  it(`必須チェックの名前は ${GATE_JOB}`, () => {
    const jobs = isRec(doc) && isRec(doc["jobs"]) ? doc["jobs"] : {};
    expect(Object.keys(jobs)).toContain(GATE_JOB);
    const gate = jobs[GATE_JOB];
    expect(isRec(gate) ? gate["name"] : undefined).toBe(GATE_JOB);
  });

  it("必須チェックと merge queue が docs/github-settings.md の記録と合う", () => {
    const recorded = new Map(
      readExpectations(readFileSync(join(REPO_ROOT, "docs/github-settings.md"), "utf8")).map((e) => [e.key, e.value]),
    );
    expect(recorded.get("rulesets.main.rules.required_status_checks.required_status_checks")).toEqual([
      expect.objectContaining({ context: GATE_JOB }),
    ]);
    // キューを使うなら merge_group で回す（来ないとキューが止まる）。キューの代わりに strict を外さない。
    expect(recorded.has("rulesets.main.rules.merge_queue.merge_method")).toBe(events.has("merge_group"));
    expect(recorded.get("rulesets.main.rules.required_status_checks.strict_required_status_checks_policy")).toBe(
      !events.has("merge_group"),
    );
  });
});
