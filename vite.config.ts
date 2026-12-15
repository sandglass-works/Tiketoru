/**
 * 画面（React の SPA）と Worker を1つの Vite のプロジェクトで組む。Worker の設定は cloudflare.config.ts が持ち、
 * Cloudflare Vite plugin がそれを読んで `cf dev` で Worker を手元の workerd で動かし、`cf build` でまとめて出す。
 *
 * タスクごとの worktree では、作るときに割り当てた待受ポート（`.dev-port`。scripts/worktree/layout.ts）で起動し、
 * 埋まっていれば別のポートへずれずに落ちる（ずれると、エージェントが他の作業場所の画面を自分のものとして確かめる）。
 * Workers の inspector も同じポートから決める（既定の 9229 から空きを探すと、同時に起こした2本が取り合う）。
 * メインの作業場所は `.dev-port` を持たず、Vite の既定（5173）のまま。
 */
import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { INSPECTOR_OFFSET, readDevPort } from "./scripts/worktree/layout.ts";

const port = readDevPort(import.meta.dirname);

export default defineConfig({
  plugins: [
    react(),
    cloudflare({
      ...(port === undefined ? {} : { inspectorPort: port + INSPECTOR_OFFSET }),
      ...(process.env["TIKETORU_LOAD_TEST"] === "1" || process.env["TIKETORU_UI_TRIAL"] === "1"
        ? { persistState: false }
        : {}),
    }),
  ],
  ...(port === undefined ? {} : { server: { port, strictPort: true } }),
});
