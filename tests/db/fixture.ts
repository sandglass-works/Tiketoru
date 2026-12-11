import type { Client } from "pg";
import { inject, test } from "vitest";
import { withClient } from "../../scripts/db/local.ts";
import { createTestDatabase, dropTestDatabase } from "./postgres.ts";

export const dbTest = test.extend<{ $file: { db: Client } }>({
  db: [
    // eslint-disable-next-line no-empty-pattern -- Vitest は分割代入から依存する fixture を読む。db は依存を持たない。
    async ({}, use) => {
      const database = await createTestDatabase(inject("dbTemplate"));
      try {
        await withClient(database, use);
      } finally {
        await dropTestDatabase(database);
      }
    },
    { scope: "file" },
  ],
});
