import { expect, it } from "vitest";
import { sourceTexts } from "./lib/sources.ts";

const sources = sourceTexts({ roots: ["src/web"], ext: ["css", "tsx"] });
const styles = sources
  .filter((f) => f.rel.endsWith(".css"))
  .map((f) => f.text)
  .join("\n");
function token(name: string) {
  const value = new RegExp("--" + name + ":\\s*([^;]+)").exec(styles)?.[1]?.trim();
  if (!value) throw new Error("CSS トークンがありません " + name);
  return value;
}
function luminance(color: string) {
  if (!/^#[0-9a-f]{6}$/i.test(color)) throw new Error("6桁の色を指定してください " + color);
  return [0.2126, 0.7152, 0.0722].reduce((sum, weight, index) => {
    const value = parseInt(color.slice(1 + 2 * index, 3 + 2 * index), 16) / 255;
    return sum + weight * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  }, 0);
}
it.each([
  ["ink", "canvas"],
  ["ink", "panel"],
  ["muted", "panel"],
  ["accent", "canvas"],
  ["accent", "tint"],
  ["panel", "accent"],
  ["panel", "danger"],
  ["panel", "success"],
])("%s と %s の本文コントラストは4.5以上", (a, b) => {
  const pair = [luminance(token(a)), luminance(token(b))];
  expect((Math.max(...pair) + 0.05) / (Math.min(...pair) + 0.05)).toBeGreaterThanOrEqual(4.5);
});
it("通常の重なり順とトークン外の色・角丸・影を検査する", () => {
  const levels = ["heading", "band", "options", "screen", "tip", "toast"].map((name) => Number(token("layer-" + name)));
  expect(levels).toEqual([...new Set(levels)].sort((a, b) => a - b));
  const raw = (css: string) =>
    css
      .replace(/:root\s*\{[^}]*\}/g, "")
      .match(/#[0-9a-f]{3,8}\b|\brgba?\(|(?:border-radius|box-shadow):\s*(?![^;}]*var\()[^;}]+/gi) ?? [];
  expect(raw("p{color:#fefefe;border-radius:3px}")).toHaveLength(2);
  expect(raw(styles)).toEqual([]);
  expect(styles.match(/:focus-visible/g)).toHaveLength(1);
});
it("共通の表示部品には開発用の見本がある", () => {
  const parts = sources.find((f) => f.rel.endsWith("/parts.tsx"))?.text ?? "";
  const gallery = sources.find((f) => f.rel.endsWith("/gallery.tsx"))?.text ?? "";
  const components = Array.from(parts.matchAll(/export function ([A-Z]\w*)[<(]/g), (m) => m[1]);
  expect(components.length).toBeGreaterThan(8);
  const uses = (source: string, name: string) => new RegExp("<" + name + "(?:\\s|/?>)").test(source);
  for (const name of components) {
    if (!name) throw new Error("部品名が必要です");
    expect(uses(gallery, name), name + " を見本に追加する").toBe(true);
  }
});
