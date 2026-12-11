import { readFile } from "node:fs/promises";
import type { TestProject } from "vitest/node";
import { createTestDatabase, dropTestDatabase, withClient } from "./postgres.ts";

declare module "vitest" {
  interface ProvidedContext {
    dbTemplate: string;
  }
}

export default async function setup(project: TestProject) {
  const migration = await readFile(new URL("./fixture.sql", import.meta.url), "utf8");
  const template = await createTestDatabase();
  try {
    await withClient(template, (db) => db.query(migration));
    project.provide("dbTemplate", template);
  } catch (error) {
    await dropTestDatabase(template);
    throw error;
  }
  return () => dropTestDatabase(template);
}
