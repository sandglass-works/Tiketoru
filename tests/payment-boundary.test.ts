import ts from "typescript";
import { expect, it, vi } from "vitest";
import { sourceTexts, stripComments } from "./lib/sources.ts";

// cf が入口を参照として読むところだけ代える。mode ごとの設定関数と束縛の生成は本物を呼ぶ。
vi.mock("../src/worker/entry.ts", () => ({ default: "production" }));
vi.mock("../src/worker/load-entry.ts", () => ({ default: "load" }));
vi.mock("../src/worker/mock-entry.ts", () => ({ default: "mock" }));

it("決済・業務指標は環境を分け、本番では模擬決済を外しトレースを間引く", async () => {
  const path = "../cloudflare.config.ts";
  const { default: configure } = (await import(path)) as {
    default: (context: { mode: string }) => {
      worker: {
        name: string;
        triggers: { name: string; deadLetterQueue?: string; maxRetries?: number }[];
        entrypoint: { default: string };
        exports: Record<string, unknown>;
        env: Record<string, unknown>;
      };
    };
  };
  for (const mode of ["development", "test", "staging", "production"]) {
    const { worker } = configure({ mode });
    expect(worker).toMatchObject({
      observability: {
        redactQueryString: true,
        logs: { enabled: true, invocationLogs: false },
        traces: { enabled: true, headSamplingRate: mode === "production" ? 0.01 : 1 },
      },
      env: {
        BUSINESS_METRICS: { type: "analytics-engine-dataset", name: worker.name.replaceAll("-", "_") + "_business" },
        LOCAL_METRICS_LOG: { type: "json", value: mode === "development" || mode === "test" },
      },
    });
    vi.stubEnv("TIKETORU_LOAD_TEST", "1");
    try {
      const loadWorker = configure({ mode }).worker;
      expect(Object.hasOwn(loadWorker.env, "LOAD_SCENARIO")).toBe(mode === "development");
      expect(loadWorker.env["BUSINESS_METRICS"]).toMatchObject({
        name: loadWorker.name.replaceAll("-", "_") + "_business",
      });
      expect(loadWorker.name !== worker.name).toBe(mode === "development");
      expect(loadWorker.entrypoint.default).toBe(mode === "development" ? "load" : worker.entrypoint.default);
      expect(loadWorker.triggers).toContainEqual(expect.objectContaining({ schedule: "* * * * *" }));
      for (const queue of ["payment-events", "outbox"]) {
        const dlq = loadWorker.name + "-" + queue + "-dlq";
        expect(loadWorker.triggers.some((trigger) => trigger.name === dlq)).toBe(mode === "development");
      }
    } finally {
      vi.unstubAllEnvs();
    }
    for (const [binding, kind] of [
      ["PAYMENT_EVENTS", "payment-events"],
      ["OUTBOX_QUEUE", "outbox"],
    ] as const) {
      const name = worker.name + "-" + kind;
      expect(worker.env[binding]).toMatchObject({ name });
      expect(worker.triggers.find((trigger) => trigger.name === name)).toMatchObject({
        deadLetterQueue: name + "-dlq",
        maxRetries: 10,
      });
    }
    expect(worker.triggers).toContainEqual(expect.objectContaining({ schedule: "* * * * *" }));
    expect(worker.exports).toHaveProperty("ProviderGate");
    const stripeEnabled = mode === "staging" || mode === "production";
    expect(Object.hasOwn(worker.env, "STRIPE_SECRET_KEY")).toBe(stripeEnabled);
    expect(Object.hasOwn(worker.env, "STRIPE_WEBHOOK_SECRET")).toBe(stripeEnabled);
    expect(worker.entrypoint.default).toBe(mode === "production" ? "production" : "mock");
    expect(Object.keys(worker.exports).includes("MockPayment")).toBe(mode !== "production");
    expect(
      Object.keys(worker.env)
        .filter((name) => name.startsWith("MOCK_"))
        .sort(),
    ).toEqual(mode === "production" ? [] : ["MOCK_PAYMENT_OPTIONS", "MOCK_WEBHOOK_SECRET"]);
  }
});

function referencesMockHost({ rel, text }: { rel: string; text: string }): boolean {
  const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest);
  function visit(node: ts.Node): true | undefined {
    let url: string | undefined;
    if (ts.isStringLiteralLike(node)) url = node.text;
    else if (ts.isTemplateExpression(node))
      url = node.head.text + node.templateSpans.map((span) => "0" + span.literal.text).join("");
    if (url !== undefined && URL.parse(url)?.hostname === "mock.invalid") return true;
    return ts.forEachChild(node, visit);
  }
  return visit(source) === true;
}

it("模擬ホストを指す URL を拾い、別のホストのクエリに含まれる URL は除く", () => {
  const scan = (text: string) => referencesMockHost({ rel: "sample.ts", text });
  expect(scan('fetch("https://example.com/?next=https://mock.invalid/payment")')).toBe(false);
  expect(scan('fetch("https://mock.invalid:443")')).toBe(true);
  expect(scan("fetch(`https://mock.invalid/${path}`)")).toBe(true);
  expect(scan('// fetch("https://mock.invalid/payment")')).toBe(false);
});

it("模擬の名前空間と通知鍵に触れる箇所を決済の接続と模擬サービス内に限る", () => {
  const files = sourceTexts({ roots: ["src"], ext: ["ts", "tsx"] });
  const hosts = files.filter(referencesMockHost).map((f) => f.rel);
  expect(hosts).toEqual(["src/durable/mock-payment.ts", "src/payments/mock-transport.ts"]);
  const readers = files
    .filter(({ rel, text }) =>
      /\b(?:MockPayment|MOCK_WEBHOOK_SECRET|MOCK_PAYMENT_OPTIONS)\b/.test(stripComments(text, rel)),
    )
    .map((f) => f.rel);
  expect(readers).toEqual([
    "src/durable/mock-payment.ts",
    "src/payments/settings.ts",
    "src/worker/load-entry.ts",
    "src/worker/mock-entry.ts",
    "src/worker/payment-provider.ts",
  ]);
});
