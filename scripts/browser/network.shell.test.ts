import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { it, expect } from "vitest";
import { browserConfig, languageEnv } from "./config.ts";

/** 別ポートを本番の代役にする。転送後にエラーが見えても、リクエストが届いていれば失敗。 */
async function listen(handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, "localhost");
  await once(server, "listening");
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("待受ポートがありません");
  return { server, origin: `http://localhost:${address.port}` };
}

it("Chromium は別ポートへ直接・リンク・HTTP 転送のどれでも接続せず、自分の dev は開ける", async () => {
  let hits = 0;
  const other = await listen((_req, res) => {
    hits++;
    res.end("別の作業場所");
  });
  const root = await mkdtemp(join(tmpdir(), "pw-local-"));
  try {
    const dev = await listen((req, res) => {
      if (req.url === "/redirect") res.writeHead(302, { Location: other.origin });
      else res.setHeader("Content-Type", "text/html");
      res.end(`<title>dev</title><a href="${other.origin}/">link</a>`);
    });
    try {
      const { browser } = browserConfig(root, dev.origin);
      const context = await chromium.launchPersistentContext(browser.userDataDir, {
        ...browser.launchOptions,
        ...browser.contextOptions,
        env: { ...process.env, ...languageEnv },
      });
      try {
        const page = await context.newPage();
        await page.goto(dev.origin);
        expect(await page.title()).toBe("dev");
        expect(
          await page.evaluate(
            "[navigator.language, Intl.DateTimeFormat().resolvedOptions().timeZone, innerWidth, innerHeight]",
          ),
        ).toEqual(["ja-JP", "Asia/Tokyo", 1280, 800]);
        await expect(page.goto(other.origin)).rejects.toThrow();
        await page.goto(dev.origin);
        const failed = page.waitForEvent("requestfailed", (r) => r.url() === other.origin + "/");
        await page.getByText("link").click();
        await failed;
        await expect(page.goto(dev.origin + "/redirect")).rejects.toThrow();
        expect(hits).toBe(0);
        await page.goto(dev.origin);
        expect(await page.title()).toBe("dev");
      } finally {
        await context.close();
      }
    } finally {
      await dev.server[Symbol.asyncDispose]();
    }
  } finally {
    await other.server[Symbol.asyncDispose]();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);
