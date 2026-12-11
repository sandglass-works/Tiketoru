import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema/{catalog,members,sales,settlement}.ts",
  out: "./src/db/migrations",
});
