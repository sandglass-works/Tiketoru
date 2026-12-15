import { drizzle } from "drizzle-orm/node-postgres";
import { createServer } from "vite";
import { withClient } from "../db/local.ts";
import { seedCatalog } from "../db/seed-catalog.ts";
import { LOCAL_DATABASE } from "../db/settings.ts";
import { trialTicketKeys } from "../gate/setup.ts";
import { withTrialPostgres } from "../load/postgres.ts";
import { isLinked } from "../worktree/git.ts";
import { devOrigin } from "./config.ts";

const root = process.cwd();
if (!isLinked(root)) throw new Error("画面確認用の worktree で実行してください");
const origin = devOrigin(root, false);
if (process.env["TIKETORU_OPS"] === "1" || process.env["TIKETORU_LOAD_TEST"] === "1")
  throw new Error("運用演習や負荷試験と同時に起動できません");

process.env["TIKETORU_UI_TRIAL"] = "1";
process.env["TICKET_KEYS"] = trialTicketKeys();
const stop = new Promise<void>((resolve) => {
  process.once("SIGTERM", () => resolve());
  process.once("SIGINT", () => resolve());
});

await withTrialPostgres(async () => {
  await withClient(LOCAL_DATABASE, (client) => seedCatalog(drizzle(client)));
  const server = await createServer({ server: { host: "localhost", open: false } });
  try {
    await server.listen();
    console.log("保存・確定の確認用", origin, "終了は browser_close の後に pnpm dev:stop");
    await stop;
  } finally {
    await server.close();
  }
});
