import { expect, it, vi } from "vitest";
import { sourceTexts, stripComments } from "./lib/sources.ts";

// cf が入口を参照として読むところだけ代える。mode ごとの設定関数と束縛の生成は本物を呼ぶ。
vi.mock("../src/worker/entry.ts", () => ({ default: "production" }));
vi.mock("../src/worker/mock-entry.ts", () => ({ default: "mock" }));

it("本番には模擬の名前空間・設定・鍵も、模擬クラスを公開する入口もない", async () => {
  const path = "../cloudflare.config.ts";
  const { default: configure } = (await import(path)) as {
    default: (context: { mode: string }) => {
      worker: { entrypoint: { default: string }; exports: Record<string, unknown>; env: Record<string, unknown> };
    };
  };
  for (const mode of ["development", "test", "staging", "production"]) {
    const { worker } = configure({ mode });
    expect(worker.exports).toHaveProperty("ProviderGate");
    expect(worker.entrypoint.default).toBe(mode === "production" ? "production" : "mock");
    expect(Object.keys(worker.exports).includes("MockPayment")).toBe(mode !== "production");
    expect(
      Object.keys(worker.env)
        .filter((name) => name.startsWith("MOCK_"))
        .sort(),
    ).toEqual(mode === "production" ? [] : ["MOCK_PAYMENT_OPTIONS", "MOCK_WEBHOOK_SECRET"]);
  }
});

it("模擬の名前空間と通知鍵に触れる箇所を決済の接続と模擬サービス内に限る", () => {
  const files = sourceTexts({ roots: ["src"], ext: ["ts", "tsx"] });
  const hosts = files
    .filter(({ rel, text }) => stripComments(text, rel).includes("https://mock.invalid/"))
    .map((f) => f.rel);
  expect(hosts).toEqual(["src/durable/mock-payment.ts", "src/payments/mock-transport.ts"]);
  const readers = files
    .filter(({ rel, text }) =>
      /\b(?:MockPayment|MOCK_WEBHOOK_SECRET|MOCK_PAYMENT_OPTIONS)\b/.test(stripComments(text, rel)),
    )
    .map((f) => f.rel);
  expect(readers).toEqual([
    "src/durable/mock-payment.ts",
    "src/payments/settings.ts",
    "src/worker/mock-entry.ts",
    "src/worker/payment-provider.ts",
  ]);
});
