import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { chromium } from "playwright";
import { browserConfig, contextLanguage, devOrigin, launchLanguage } from "./config.ts";

// この作業場所で起動した通常の Worker と PostgreSQL に対して実行する。
const origin = devOrigin(process.cwd(), false);
const settings = browserConfig(process.cwd(), origin).browser;
const browser = await chromium.launch({ ...launchLanguage(), ...settings.launchOptions });
try {
  const context = await browser.newContext({ ...contextLanguage("Asia/Tokyo"), ...settings.contextOptions });
  const page = await context.newPage();
  await page.goto(origin);
  await page.getByRole("link", { name: /指定席のサンプル公演/ }).click();
  await page.getByRole("link", { name: "待合室へ" }).first().click();
  await page.getByLabel("メールアドレス", { exact: true }).fill("purchase+" + randomUUID() + "@example.com");
  await page.getByRole("button", { name: "コードを送る" }).click();
  await page.getByLabel("6桁のログインコード").waitFor();
  const cli = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const code = await cli.question("開発サーバーに届いた6桁のログインコードを入力してください\n");
    await page.getByLabel("6桁のログインコード").fill(code.trim());
  } finally {
    cli.close();
  }
  await page.getByRole("button", { name: "ログイン", exact: true }).click();
  await page.getByRole("button", { name: "待合室に並ぶ" }).click();
  await page.getByRole("button", { name: "席を選ぶ" }).click({ timeout: 120000 });
  await page.getByRole("button", { name: /第1区画/ }).click();
  await page
    .getByRole("button", { name: /指定席 / })
    .and(page.locator(":enabled"))
    .first()
    .click();
  await page.getByRole("button", { name: "仮押さえする" }).click();
  await page.getByText("仮押さえ期限", { exact: true }).waitFor();
  await page.getByRole("button", { name: "決済に進む" }).click();
  await page.getByRole("link", { name: "この注文のチケットを見る" }).click({ timeout: 120000 });
  await page
    .getByRole("link", { name: /入場可能/ })
    .first()
    .click();
  const qr = page.getByRole("img", { name: "入場用QRコード" });
  await qr.waitFor();
  assert.equal((await qr.locator("path").count()) > 0, true, "署名付きチケットの QR 図形が必要");
  console.log("公演選択・ログイン・待合室・指定席・模擬決済・発券の確認を通過しました");
} finally {
  await browser.close();
}
