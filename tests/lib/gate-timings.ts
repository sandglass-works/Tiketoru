import { writeFileSync } from "node:fs";
import type { Reporter, TestCase, TestModule } from "vitest/node";
import { WT_NEW_TIMEOUT_MS } from "./child-env.ts";

declare module "vitest" {
  interface TaskMeta {
    wtNewMs?: number;
    gateOperations?: string[];
  }
}

// 過去に時間切れを記録したファイル。各ファイルで最も長かったケースを、そのケースの制限と比べる。
const WATCHED = new Set([
  "scripts/eslint/restricted-syntax.test.ts",
  "scripts/eslint/typed-rules.test.ts",
  "scripts/gate/cli.shell.test.ts",
  "src/worker/index.workers.test.ts",
]);

function budget(ms: number, limit: number): string {
  if (limit === 0) return `${ms}ms（制限なし）`;
  const remaining = limit - ms;
  return `${ms}/${limit}ms（${remaining >= 0 ? "残り" : "超過"} ${Math.abs(remaining)}ms）`;
}

function caseLimit(test: TestCase): number {
  return test.options.timeout ?? test.project.config.testTimeout;
}

function caseTiming(test: TestCase, duration: number): string {
  const limit = caseLimit(test);
  const timedOut = test.result().errors?.some((err) => err.name === "TestTimeoutError");
  return `  ${test.module.relativeModuleId} > ${test.name}  ${budget(duration, limit)}${timedOut ? " 打ち切り" : ""}`;
}

/** 各 Vitest プロセスが自分の工程の要約を書く。gate の step が終了コードと一緒に表示する。 */
export function gateTimings(output: string): Reporter {
  return {
    onTestRunEnd(modules: readonly TestModule[]) {
      const slowest = [...modules].sort((a, b) => b.diagnostic().duration - a.diagnostic().duration).slice(0, 5);
      const lines = ["  ファイル別のテスト・フック実行時間（上位5件）"];
      for (const mod of slowest) lines.push(`  ${mod.relativeModuleId}  ${Math.round(mod.diagnostic().duration)}ms`);

      let maxNew: number | undefined;
      for (const mod of modules) {
        const measured = new Map<TestCase, number>();
        let longest: TestCase | undefined;
        let longestMs = -1;
        for (const test of mod.children.allTests()) {
          const { wtNewMs, gateOperations } = test.meta();
          if (wtNewMs !== undefined) maxNew = Math.max(maxNew ?? 0, wtNewMs);
          if (gateOperations?.length) lines.push(`  端末 CLI の内訳  ${gateOperations.join("、")}`);
          const ms = test.diagnostic()?.duration;
          if (ms === undefined) continue;
          const limit = caseLimit(test);
          // 未監視のケースも余裕が半分を切ったら表示する。Knip は分けた両方の時間を残す。
          if ((limit > 0 && ms > limit / 2) || mod.relativeModuleId === "tests/code-quality.shell.test.ts") {
            measured.set(test, ms);
          }
          if (WATCHED.has(mod.relativeModuleId) && ms > longestMs) {
            longest = test;
            longestMs = ms;
          }
        }
        if (longest) measured.set(longest, longestMs);
        for (const [test, ms] of measured) lines.push(caseTiming(test, Math.round(ms)));
      }
      if (maxNew !== undefined) lines.push(`  wt:new 子プロセスの最大  ${budget(maxNew, WT_NEW_TIMEOUT_MS)}`);
      writeFileSync(output, lines.join("\n") + "\n");
    },
  };
}
