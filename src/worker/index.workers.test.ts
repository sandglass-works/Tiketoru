/**
 * Workers の実行環境（workerd）の上で Worker の入口を呼ぶ見本。束縛・Durable Objects・Queues を使うテストはこの層に書く。
 * Worker の設定は cloudflare.config.ts の mode `test` から読む（vitest.config.ts の workers プロジェクト）。
 */
import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";
// 最初の fetch がテスト用の入口と依存を読み込むため、テストの収集時に読み込みを済ませる。
import "./mock-entry.ts";

it("生存確認が workerd の上で 200 と ok を返す", async () => {
  const response = await exports.default.fetch("https://example.com/api/health");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
});

it("知らない API は 404 を返す", async () => {
  const response = await exports.default.fetch("https://example.com/api/unknown");
  expect(response.status).toBe(404);
});
