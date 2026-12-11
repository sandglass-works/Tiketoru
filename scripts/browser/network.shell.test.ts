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
        // 拒否後は Chromium のエラーページが遅れて開くため、次の経路は別のタブで確かめる。
        const directPage = await context.newPage();
        await directPage.goto(dev.origin);
        expect(await directPage.title()).toBe("dev");
        expect(
          await directPage.evaluate(
            "[navigator.language, Intl.DateTimeFormat().resolvedOptions().timeZone, innerWidth, innerHeight]",
          ),
        ).toEqual(["ja-JP", "Asia/Tokyo", 1280, 800]);
        await expect(directPage.goto(other.origin)).rejects.toThrow();

        const linkPage = await context.newPage();
        await linkPage.goto(dev.origin);
        await Promise.all([
          linkPage.waitForEvent("requestfailed", (r) => r.isNavigationRequest() && r.url() === other.origin + "/"),
          linkPage.getByRole("link", { name: "link" }).click(),
        ]);

        const redirectPage = await context.newPage();
        const redirectUrl = dev.origin + "/redirect";
        const [redirect] = await Promise.all([
          redirectPage.waitForResponse(redirectUrl),
          expect(redirectPage.goto(redirectUrl)).rejects.toThrow(),
        ]);
        expect(redirect.status()).toBe(302);

        const devPage = await context.newPage();
        await devPage.goto(dev.origin);
        expect(await devPage.title()).toBe("dev");
        expect(hits).toBe(0);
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
