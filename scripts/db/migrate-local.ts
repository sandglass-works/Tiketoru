import { prepareLocalRole, withClient } from "./local.ts";
import { LOCAL_DATABASE } from "./settings.ts";
import { runMigrations } from "./migrate.ts";

await withClient(LOCAL_DATABASE, async (client) => {
  await prepareLocalRole(client);
  await runMigrations(client);
});
