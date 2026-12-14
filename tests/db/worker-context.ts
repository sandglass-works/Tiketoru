import "vitest";

declare module "vitest" {
  interface ProvidedContext {
    workerDatabaseUrl: string | null;
    shoppingFixture: { performanceId: string; ticketTypeId: string };
  }
}
