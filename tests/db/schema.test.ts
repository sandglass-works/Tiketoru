import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { sourceTexts, stripComments } from "../lib/sources.ts";

function imageOf(file: string): string {
  const [source] = sourceTexts({ roots: [file] });
  if (source === undefined) throw new Error(`設定が見つからない: ${file}`);
  const config = parse(source.text) as {
    services?: { postgres?: { image: string } };
    jobs?: { "quality-gate": { services: { postgres: { image: string } } } };
  };
  const image = (config.services ?? config.jobs?.["quality-gate"].services)?.postgres?.image;
  if (!image) throw new Error(`PostgreSQL の image が無い: ${file}`);
  return image;
}

describe("DB の定義とマイグレーション", () => {
  it("開発 DB と CI は同じ版の PostgreSQL を使う", () => {
    expect(imageOf("compose.yaml")).toEqual(imageOf(".github/workflows/ci.yml"));
  });

  it("スキーマは共通の時刻列・単独主キー・親参照を使う", () => {
    const raw = /\btimestamp\s*\(|\buuid\s*\([^)]*\)\s*\.primaryKey\s*\(|\.references\s*\(/;
    for (const example of ['timestamp("starts_at")', 'uuid("id").primaryKey()', "uuid().references(() => users.id)"]) {
      expect(raw.test(example)).toBe(true);
    }
    const files = sourceTexts({ roots: ["src/db/schema"], ext: ["ts"] }).filter((f) => !f.rel.endsWith("/columns.ts"));
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((f) => raw.test(stripComments(f.text, f.rel))).map((f) => f.rel)).toEqual([]);
  });

  it("Drizzle の migrator は時間制限を設定する入口でだけ読む", () => {
    const imports = sourceTexts({ roots: ["src", "scripts", "tests"], ext: ["ts"], includeTests: true }).filter((f) =>
      /from ["']drizzle-orm\/node-postgres\/migrator["']/.test(f.text),
    );
    expect(imports.map((f) => f.rel)).toEqual(["scripts/db/migrate.ts"]);
  });
});
