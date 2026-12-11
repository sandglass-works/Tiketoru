/**
 * Worker の入口。いまは API の生存確認だけを持つ。API のルート・queue・scheduled はここから足す
 * （docs/design/api.md・architecture.md の「責務の分担」）。
 */
import { Hono } from "hono";

const app = new Hono().basePath("/api").get("/health", (c) => c.json({ ok: true }));

/** 画面から API の型だけを読むための型（src/web は src/worker を `import type` でだけ読める）。 */
export type AppType = typeof app;

/** @public Workers ランタイムがリクエストを渡す入口。 */
export default app;
