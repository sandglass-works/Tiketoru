import { sql, type SQLWrapper } from "drizzle-orm";
import { check, customType, integer, timestamp, uuid, type AnyPgColumn } from "drizzle-orm/pg-core";

export const citext = customType<{ data: string }>({ dataType: () => "citext" });
export const id = () => uuid("id").primaryKey().defaultRandom();
export const instant = (name: string) => timestamp(name, { withTimezone: true });
export const createdAt = () => instant("created_at").defaultNow().notNull();
export const ref = (name: string, target: () => AnyPgColumn) => uuid(name).references(target, { onDelete: "restrict" });
export const sortOrder = () => integer("sort_order").notNull().default(0);

/** DDL に定数を埋め込む。プレースホルダーは CHECK の生成には使えない。 */
export function allowed(name: string, column: SQLWrapper, values: readonly string[]) {
  const literals = values.map((value) => {
    if (!/^[a-z][a-z0-9_]*$/.test(value)) throw new Error("区分値に使えない文字があります");
    return sql.raw(`'${value}'`);
  });
  return check(name, sql`${column} IN (${sql.join(literals, sql`, `)})`);
}
