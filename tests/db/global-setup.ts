import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { events, performances, ticketTypes } from "../../src/db/schema/catalog.ts";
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
        const db = drizzle(client);
        await seedCatalog(db);
        // 一覧の匿名・Cookie 付き応答を別のテストが読み比べている間、公演一覧を変えない。
        const [sample] = await db
          .select()
          .from(performances)
          .where(eq(performances.eventId, "00000000-0000-4000-8000-000000000002"));
        if (!sample) throw new Error("自由席の日程が必要です");
        const eventId = randomUUID(),
          performanceId = randomUUID(),
          ticketTypeId = randomUUID();
        await db.insert(events).values({ id: eventId, name: "購入の確認" });
        await db.insert(performances).values({ ...sample, id: performanceId, eventId, perAccountLimit: 3 });
        await db
          .insert(ticketTypes)
          .values({ id: ticketTypeId, performanceId, kind: "general", priceYen: 3500, sold: 0, quota: 3 });
        project.provide("shoppingFixture", { performanceId, ticketTypeId });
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
