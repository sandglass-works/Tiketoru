/**
 * 画面（React の SPA）と Worker を1つの Vite のプロジェクトで組む。Worker の設定は cloudflare.config.ts が持ち、
 * Cloudflare Vite plugin がそれを読んで `cf dev` で Worker を手元の workerd で動かし、`cf build` でまとめて出す。
 */
import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), cloudflare()],
});
