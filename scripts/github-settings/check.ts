/**
 * GitHub 側の設定を API で読み、docs/github-settings.md の表と照合する。読むだけで、何も書き換えない。
 *
 *   pnpm github:check
 *
 * `gh` のログインが要る（このリポジトリを読める権限）。`{owner}/{repo}` は gh が今のリポジトリから埋める。
 * 一致すれば終了コード 0、食い違い・記録漏れがあれば一覧を出して 1。比べ方は compare.ts。
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { cliArgs } from "../lib/args.ts";
import { compareSettings, normalizeRuleset, readExpectations, type Json, type Snapshot } from "./compare.ts";

export const SETTINGS_DOC = new URL("../../docs/github-settings.md", import.meta.url);

/** `gh api <path>` の JSON。`allowMissing` なら 404 を null にする（無効の設定を 404 で返す API がある）。 */
function ghApi(path: string, options: { allowMissing?: boolean } = {}): Json {
  try {
    const out = execFileSync("gh", ["api", path], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    });
    return out.trim() === "" ? {} : (JSON.parse(out) as Json);
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "");
    if (options.allowMissing === true && /HTTP 404/.test(stderr)) return null;
    throw new Error(`gh api ${path} が失敗した: ${stderr.trim() || String(error)}`, { cause: error });
  }
}

function readSnapshot(): Snapshot {
  const base = "repos/{owner}/{repo}";
  const list = ghApi(`${base}/rulesets`);
  if (!Array.isArray(list)) throw new Error("ruleset の一覧が配列でない");
  const rulesets: Snapshot["rulesets"] = {};
  for (const item of list) {
    const id = typeof item === "object" && item !== null && !Array.isArray(item) ? item["id"] : undefined;
    if (typeof id !== "number") throw new Error(`ruleset の id が読めない: ${JSON.stringify(item)}`);
    const { name, ruleset } = normalizeRuleset(ghApi(`${base}/rulesets/${String(id)}`));
    rulesets[name] = ruleset;
  }
  const defaultSetup = ghApi(`${base}/code-scanning/default-setup`);
  return {
    repo: ghApi(base),
    security: {
      // 有効なら 204（空）、無効なら 404。
      vulnerability_alerts: ghApi(`${base}/vulnerability-alerts`, { allowMissing: true }) !== null,
      private_vulnerability_reporting: ghApi(`${base}/private-vulnerability-reporting`),
      code_scanning_default_setup:
        typeof defaultSetup === "object" && defaultSetup !== null && !Array.isArray(defaultSetup)
          ? (defaultSetup["state"] ?? null)
          : null,
    },
    actions: {
      permissions: ghApi(`${base}/actions/permissions`),
      workflow: ghApi(`${base}/actions/permissions/workflow`),
    },
    rulesets,
  };
}

if (import.meta.main) {
  cliArgs({ options: {}, usage: "使い方: pnpm github:check" });
  const expectations = readExpectations(readFileSync(SETTINGS_DOC, "utf8"));
  const { problems, compared } = compareSettings(expectations, readSnapshot());
  if (problems.length > 0) {
    console.error(`✗ GitHub の設定が docs/github-settings.md と食い違う（${String(problems.length)}件）`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.log(`✓ GitHub の設定は docs/github-settings.md と一致（${String(compared)}項目）`);
}
