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
    });
    project.provide("dbTemplate", template);
  } catch (error) {
    await dropTestDatabase(template);
    throw error;
  }
  return () => dropTestDatabase(template);
}
