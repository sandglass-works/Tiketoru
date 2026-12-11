import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { citext, createdAt, id, instant, ref } from "./columns.ts";

export const users = pgTable("users", {
  id: id(),
  email: citext("email").notNull().unique(),
  createdAt: createdAt(),
});

export const loginChallenges = pgTable("login_challenges", {
  id: id(),
  email: citext("email").notNull(),
  codeHash: text("code_hash").notNull(),
  attempts: integer("attempts").default(0).notNull(),
  expiresAt: instant("expires_at").notNull(),
  consumedAt: instant("consumed_at"),
});

export const sessions = pgTable("sessions", {
  tokenHash: text("token_hash").primaryKey(),
  userId: ref("user_id", () => users.id).notNull(),
  expiresAt: instant("expires_at").notNull(),
  createdAt: createdAt(),
});
