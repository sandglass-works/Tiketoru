import { drizzle } from "drizzle-orm/node-postgres";
import { TICKET_KINDS } from "../../src/domain/statuses.ts";
import { isAllowed } from "../../src/lib/collections.ts";
import { cliArgs } from "../lib/args.ts";
import { withClient } from "./local.ts";
import { seedCatalog } from "./seed-catalog.ts";
import { LOCAL_DATABASE } from "./settings.ts";

const usage = "pnpm db:seed [--kind reserved|general]";
const { values } = cliArgs({ options: { kind: { type: "string" } }, usage });
const kind = values.kind;
if (kind !== undefined && !isAllowed(TICKET_KINDS, kind)) {
  console.error(usage);
  process.exit(2);
}
await withClient(LOCAL_DATABASE, (client) => seedCatalog(drizzle(client), kind));
console.log("サンプル公演を用意しました。GET /api/events で確認できます。");
