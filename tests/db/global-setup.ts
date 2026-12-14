import { drizzle } from "drizzle-orm/node-postgres";
import { seedCatalog } from "../../scripts/db/seed-catalog.ts";
import type { TestProject } from "vitest/node";
import { prepareLocalRole, withClient } from "../../scripts/db/local.ts";
import { runMigrations } from "../../scripts/db/migrate.ts";
import { createTestDatabase, dropTestDatabase } from "./postgres.ts";

declare module "vitest" {
  interface ProvidedContext {
    dbTemplate: string;
  }
}

export default async function setup(project: TestProject) {
  const template = await createTestDatabase();
  try {
    await withClient(template, async (client) => {
      await prepareLocalRole(client);
      await runMigrations(client);
      if (project.name === "workers") {
        await seedCatalog(drizzle(client));
        const url = new URL("postgresql://localhost");
        url.hostname = client.host === "::1" ? "[::1]" : client.host;
        url.port = String(client.port);
        url.username = "tiketoru_app";
        url.password = "unused"; // 手元の trust 認証でも Hyperdrive の構成にはパスワード欄が要る。
        url.pathname = template;
        project.provide("workerDatabaseUrl", url.href);
      }
    });
    project.provide("dbTemplate", template);
  } catch (error) {
    await dropTestDatabase(template);
    throw error;
  }
  return () => dropTestDatabase(template);
}
