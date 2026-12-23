import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import { sourceTexts, stripComments } from "./lib/sources.ts";

// cf が入口を参照として読むところだけ代える。mode ごとの設定関数と束縛の生成は本物を呼ぶ。
vi.mock("../src/worker/entry.ts", () => ({ default: "production" }));
vi.mock("../src/worker/load-entry.ts", () => ({ default: "load" }));
vi.mock("../src/worker/ops-entry.ts", () => ({ default: "ops" }));
vi.mock("../scripts/ops/target.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../scripts/ops/target.ts")>();
  return {
    ...actual,
    localTarget: () => ({
      target: actual.opsTarget(5200, "127.0.0.1:5433"),
      connectionString: "postgresql://localhost:5433/tiketoru",
    }),
  };
});
vi.mock("../src/worker/mock-entry.ts", () => ({ default: "mock" }));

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

const remoteSettings = {
  HYPERDRIVE_ID: "00000000000000000000000000000000",
  MEMBER_LIMIT_NAMESPACE: "42",
  TURNSTILE_HOSTNAME: "example.invalid",
  TURNSTILE_SITE_KEY: "public-example",
};

const stripeOrigin = "https://example.invalid";

function setRemoteSettings() {
  vi.stubEnv("STRIPE_RETURN_ORIGIN", stripeOrigin);
  vi.stubEnv("MAIL_FROM", "login@example.com");
  for (const [name, value] of Object.entries(remoteSettings)) vi.stubEnv(name, value);
}

afterEach(() => vi.unstubAllEnvs());

it.each(["development", "test", "staging", "production"])("%s では既定の公開の入口を閉じる", (mode) => {
  setRemoteSettings();
  expect(configure({ mode }).worker).toMatchObject({ workersDev: false, previewUrls: false });
});

it("本番だけ送信元を検査し、同じアドレスからの送信だけを許す", () => {
  setRemoteSettings();
  expect(configure({ mode: "production" }).worker.env).toMatchObject({
    MAIL_MODE: { value: "send" },
    MAIL_FROM: { value: "login@example.com" },
    EMAIL: { type: "send-email", allowedSenderAddresses: ["login@example.com"] },
  });
  for (const mode of ["development", "test", "staging"]) {
    const { env } = configure({ mode }).worker;
    expect(env).not.toHaveProperty("EMAIL");
    expect(env).not.toHaveProperty("MAIL_FROM");
    expect(env["MAIL_MODE"]).toMatchObject({ value: mode === "staging" ? "disabled" : "log" });
  }
  for (const invalid of [undefined, "", "  ", "invalid", "a@example.com,b@example.com"]) {
    vi.stubEnv("MAIL_FROM", invalid);
    expect(() => configure({ mode: "production" })).toThrow("MAIL_FROM");
  }
});

it.each(["staging", "production"])("%s では必須の設定を束縛に渡し、欠けた項目の名前を報告する", (mode) => {
  setRemoteSettings();
  const { env } = configure({ mode }).worker;
  expect(env["HYPERDRIVE"]).toMatchObject({ id: remoteSettings.HYPERDRIVE_ID });
  expect(env["MEMBER_LIMIT"]).toMatchObject({ namespace: remoteSettings.MEMBER_LIMIT_NAMESPACE });
  expect(env["TURNSTILE_HOSTNAME"]).toMatchObject({ value: remoteSettings.TURNSTILE_HOSTNAME });
  expect(env["TURNSTILE_SITE_KEY"]).toMatchObject({ value: remoteSettings.TURNSTILE_SITE_KEY });
  for (const [name, valid] of Object.entries(remoteSettings)) {
    for (const missing of [undefined, "", "   "]) {
      vi.stubEnv(name, missing);
      expect(() => configure({ mode })).toThrow(name);
    }
    vi.stubEnv(name, valid);
  }
});

it.each([
  ["production", "mock", "live"],
  ["staging", "stripe", "sandbox"],
])("%s の Stripe は鍵の値なしで設定でき、HTTPS の戻り先を必須にする", (mode, provider, stripeMode) => {
  setRemoteSettings();
  vi.stubEnv("PAYMENT_PROVIDER", provider);
  vi.stubEnv("STRIPE_SECRET_KEY", undefined);
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", undefined);
  expect(configure({ mode }).worker.env).toMatchObject({
    PAYMENT_PROVIDER: { value: "stripe" },
    STRIPE_MODE: { value: stripeMode },
    STRIPE_RETURN_ORIGIN: { value: stripeOrigin },
  });
  for (const invalid of [undefined, "", "   ", "not-a-url", "http://example.invalid", "https://test@example.com"]) {
    vi.stubEnv("STRIPE_RETURN_ORIGIN", invalid);
    expect(() => configure({ mode })).toThrow("STRIPE_RETURN_ORIGIN");
  }
});

it("staging の模擬決済は Stripe の戻り先を省略でき、既存注文用に渡した値は保持する", () => {
  setRemoteSettings();
  vi.stubEnv("PAYMENT_PROVIDER", undefined);
  expect(configure({ mode: "staging" }).worker.env).toMatchObject({
    PAYMENT_PROVIDER: { value: "mock" },
    STRIPE_RETURN_ORIGIN: { value: stripeOrigin },
  });
  vi.stubEnv("STRIPE_RETURN_ORIGIN", undefined);
  expect(configure({ mode: "staging" }).worker.env["PAYMENT_PROVIDER"]).toMatchObject({ value: "mock" });
});

it.each(["development", "test"])("%s はクラウド用の設定がなくても手元の値で動く", (mode) => {
  for (const name of [...Object.keys(remoteSettings), "STRIPE_RETURN_ORIGIN"]) vi.stubEnv(name, undefined);
  const { env } = configure({ mode }).worker;
  expect(env["HYPERDRIVE"]).toMatchObject({ id: "local" });
  expect(env["MEMBER_LIMIT"]).toMatchObject({ namespace: "1" });
  expect(env["TURNSTILE_HOSTNAME"]).toMatchObject({ value: "example.com" });
  expect(env["TURNSTILE_SITE_KEY"]).toMatchObject({ value: "" });
});

it("決済・業務指標は環境を分け、本番では模擬決済を外しトレースを間引く", () => {
  for (const mode of ["development", "test", "staging", "production"]) {
    setRemoteSettings();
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

it("演習の入口・退避先・短い再試行は明示した開発環境だけに束縛する", () => {
  setRemoteSettings();
  vi.stubEnv("TIKETORU_OPS", "1");
  const { worker } = configure({ mode: "development" });
  expect(worker.entrypoint.default).toBe("ops");
  expect(worker.env).toHaveProperty("OPS_DLQ");
  expect(worker.env["OPS_TARGET"]).toMatchObject({ value: { mode: "development", worker: worker.name, dbPort: 5433 } });
  for (const kind of ["payment-events", "outbox"]) {
    const name = worker.name + "-" + kind;
    expect(worker.triggers).toContainEqual(
      expect.objectContaining({ name, maxBatchSize: 1, maxRetries: 1, deadLetterQueue: name + "-dlq" }),
    );
    expect(worker.triggers).toContainEqual(expect.objectContaining({ name: name + "-dlq" }));
  }
  for (const mode of ["staging", "production", "test"]) {
    const remote = configure({ mode }).worker;
    expect(remote.entrypoint.default).not.toBe("ops");
    expect(remote.env).not.toHaveProperty("OPS_DLQ");
    expect(remote.env).not.toHaveProperty("OPS_TARGET");
    expect(remote.triggers.some((t) => t.name?.endsWith("-dlq"))).toBe(false);
  }
  vi.stubEnv("TIKETORU_LOAD_TEST", "1");
  expect(() => configure({ mode: "development" })).toThrow("同時");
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
