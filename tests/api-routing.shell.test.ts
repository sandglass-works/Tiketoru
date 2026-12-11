import { hc } from "hono/client";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { AppType } from "../src/worker/index.ts";

let server: ViteDevServer | undefined;
let origin: string;

beforeAll(async () => {
  server = await createServer({
    mode: "test",
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, watch: null },
  });
  await server.listen();
  const url = server.resolvedUrls?.local[0];
  if (url === undefined) throw new Error("テスト用サーバーの URL が取得できない");
  origin = url;
}, 30_000);

afterAll(async () => {
  await server?.close();
});

it.each(["/api", "/api/"])("%s は未定義の API として 404 を返す", async (path) => {
  const response = await fetch(new URL(path, origin), { headers: { Accept: "application/json" } });
  expect(response.status).toBe(404);
});

it("画面の URL を直に開くと HTML を返す", async () => {
  const response = await fetch(new URL("/events/example", origin), { headers: { Accept: "text/html" } });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/html");
});

it("画面用の型付きクライアントから生存確認を呼べる", async () => {
  const client = hc<AppType>(origin);
  const response = await client.api.health.$get();
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.ok).toBe(true);
});
