import { resolveConfig } from "vite";
import { expect, it } from "vitest";
import { relFromRepo } from "./lib/ts-project.ts";

it("Cloudflare の設定の依存先が開発サーバーで src の読み込みを妨げない", async () => {
  // プラグインは設定が読み込んだファイルを Vite の配信禁止リストに加える。
  const config = await resolveConfig({ mode: "test", server: { watch: null } }, "serve", "test");
  const denied = config.server.fs.deny.map(relFromRepo);
  expect(denied).toContain("cloudflare.config.ts");
  expect(denied.filter((file) => file.startsWith("src/"))).toEqual([]);
});
