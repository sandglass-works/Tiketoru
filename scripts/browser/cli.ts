import { createRequire } from "node:module";
import { join, dirname } from "node:path";
import { execve } from "node:process";
import { parseCliArgs } from "../lib/args.ts";
import { topOf, isLinked } from "../worktree/git.ts";
import { devOrigin, languageEnv, mcpArgs, prepareConfig, profileOf } from "./config.ts";
import { reapBrowsers } from "./processes.ts";

function run(argv: string[]) {
  const [command, ...rest] = argv;
  const root = topOf(process.cwd());
  const usage = "mcp:setup [--dry-run] / mcp:reap [--dry-run]";
  if (command === "reap") {
    const { values } = parseCliArgs(rest, { options: { "dry-run": { type: "boolean" } }, usage });
    const pids = reapBrowsers(root, Boolean(values["dry-run"]), 30 * 60);
    console.log(`対象のブラウザ PID: ${pids.join(" ") || "なし"}`);
    return;
  }
  const origin = devOrigin(root, !isLinked(root));
  const require = createRequire(import.meta.url);
  const pkg = require.resolve("playwright/package.json");
  if (command === "setup") {
    const { values } = parseCliArgs(rest, { options: { "dry-run": { type: "boolean" } }, usage });
    const { path, changed } = prepareConfig(root, origin, Boolean(values["dry-run"]));
    console.log(
      `Playwright ${(require(pkg) as { version: string }).version}\n${origin}\nプロファイル: ${profileOf(root)}\n設定: ${path}（${changed ? "生成対象" : "変更なし"}）\n次の MCP 起動で反映します。`,
    );
    return;
  }
  if (command !== "start") throw new Error(usage);
  parseCliArgs(rest, { options: {}, usage });
  prepareConfig(root, origin, false);
  // roots を渡さないクライアントでもファイルの基準は作業ツリー。MCP の stdin/stdout と PID を引き継ぐ。
  process.chdir(root);
  if (!execve) throw new Error("リポジトリで指定した Node の版で実行してください。");
  Object.assign(process.env, languageEnv);
  execve(
    process.execPath,
    [process.execPath, join(dirname(pkg), "cli.js"), ...mcpArgs(root)],
    process.env as Record<string, string>,
  );
}

try {
  run(process.argv.slice(2));
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
