import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readDevPort, MAIN_DEV_PORT } from "../worktree/layout.ts";

/** Chromium の表示言語とブラウザテストの基準サイズ。時刻帯だけは用途に応じて指定する。 */
const locale = "ja-JP";
export const languageEnv = { LANG: "ja_JP.UTF-8", LC_ALL: "ja_JP.UTF-8" };
const langArg = "--lang=" + locale;
export const contextLanguage = (timezoneId: "UTC" | "Asia/Tokyo") => ({ locale, timezoneId });
export const launchLanguage = () => ({ args: [langArg], env: { ...process.env, ...languageEnv } });
export const viewport = { width: 1280, height: 800 };
export const profileOf = (root: string) => join(root, "scratch", "playwright", "profile");

export const configPath = (root: string) => join(root, "scratch", "playwright", "mcp.json");

export const mcpArgs = (root: string) => [
  "mcp",
  "--config",
  configPath(root),
  "--user-data-dir",
  profileOf(root),
  "--image-responses",
  "omit",
];

export function devOrigin(root: string, isMain: boolean): string {
  const port = readDevPort(root) ?? (isMain ? MAIN_DEV_PORT : undefined);
  if (port === undefined) throw new Error("割当ポートを読めません。作業場所で pnpm wt:setup を実行してください。");
  return `http://localhost:${port}`;
}

export function browserConfig(root: string, origin: string) {
  // MCP の origin フィルターは HTTP 転送に効かない。Chromium 自身でも、自分の dev と HMR だけを直結させる。
  // 他の宛先用のプロキシは Chromium のリゾルバーで必ず名前解決に失敗し、直接接続へのフォールバックもない。
  return {
    browser: {
      browserName: "chromium",
      userDataDir: profileOf(root),
      launchOptions: {
        headless: true,
        channel: "chromium-headless-shell",
        args: [
          langArg,
          "--proxy-server=http://blocked.invalid:80",
          "--host-resolver-rules=MAP blocked.invalid ~NOTFOUND",
          `--proxy-bypass-list=<-loopback>;${origin};${origin.replace("http:", "ws:")}`,
        ],
      },
      contextOptions: { ...contextLanguage("Asia/Tokyo"), viewport, serviceWorkers: "block" as const },
    },
    network: { allowedOrigins: [origin] },
    imageResponses: "omit",
    outputDir: join(root, ".playwright-mcp"),
  };
}

/** 設定は生成物。異なる worktree が同じファイルを触らず、並行して起動しても途中の JSON を読まない。 */
export function prepareConfig(root: string, origin: string, dryRun: boolean) {
  const dir = join(root, "scratch", "playwright");
  const path = configPath(root);
  const data = JSON.stringify(browserConfig(root, origin), null, 2) + "\n";
  const changed = !existsSync(path) || readFileSync(path, "utf8") !== data;
  if (changed && !dryRun) {
    mkdirSync(dir, { recursive: true });
    const temp = path + "." + process.pid;
    writeFileSync(temp, data, { mode: 0o600 });
    renameSync(temp, path);
  }
  return { path, changed };
}
