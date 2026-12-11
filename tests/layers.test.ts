/**
 * 層の地図（docs/design/architecture.md の「ディレクトリの構成と層」）を固定する。
 * 下の層から上の層への import・地図に無い置き場のファイル・画面から読んではいけない置き場への import を落とす。
 *
 * 上の層は下の層を読んでよい。同じ層どうしは読んでよい（循環は tests/import-cycles.test.ts が見る）。
 * 地図の正はこのファイルの定数で、docs の表はその写し。
 */
import { describe, expect, it } from "vitest";
import { lineOf, relFromRepo, repoImports } from "./lib/ts-project.ts";

/** 上から順に並べた層。添字が大きいほど下の層。 */
export const LAYERS = ["道具", "入口", "Durable Objects", "外とのつなぎ", "ドメイン", "土台"] as const;
export type Layer = (typeof LAYERS)[number];

/** `src/<名前>/` と層。ここに無い `src/` の下の置き場は地図に無い。 */
export const SRC_LAYERS: Readonly<Record<string, Layer>> = {
  worker: "入口",
  web: "入口",
  durable: "Durable Objects",
  db: "外とのつなぎ",
  payments: "外とのつなぎ",
  domain: "ドメイン",
  lib: "土台",
};

/**
 * 画面（src/web）が読んでよい置き場。画面はブラウザで動くので、Worker 側の実装（DB のドライバ・秘密）を束に入れない。
 * src/worker は API の型を共有するために、型だけ（`import type`）読んでよい。
 */
export const WEB_READS: ReadonlySet<string> = new Set(["web", "domain", "lib"]);
export const WEB_READS_TYPES_ONLY: ReadonlySet<string> = new Set(["worker"]);

/** 置き場から層を決める。地図に無い置き場は null。 */
export function layerOf(rel: string): Layer | null {
  const parts = rel.split("/");
  const [top, second] = parts;
  if (/\.test\.tsx?$/.test(rel)) return "道具";
  if (top === "scripts" || top === "tests" || rel.startsWith(".claude/hooks/")) return "道具";
  if (parts.length === 1) return /\.config\.ts$/.test(rel) ? "道具" : null;
  if (top === "src" && second !== undefined && parts.length >= 3) return SRC_LAYERS[second] ?? null;
  return null;
}

/** `src/<名前>/…` の名前。src の外は null。 */
function srcArea(rel: string): string | null {
  const parts = rel.split("/");
  return parts[0] === "src" && parts.length >= 3 ? (parts[1] ?? null) : null;
}

export interface SourceImports {
  readonly rel: string;
  readonly text: string;
  readonly imports: readonly { readonly to: string; readonly pos: number; readonly typeOnly: boolean }[];
}

/** 違反を `相対パス:行（理由）` で返す。 */
export function layerOffenders(files: readonly SourceImports[]): string[] {
  return files.flatMap(({ rel, text, imports }) => {
    const from = layerOf(rel);
    if (from === null) return [`${rel}:1（層の地図に無い置き場）`];
    const fromArea = srcArea(rel);
    return imports.flatMap(({ to, pos, typeOnly }) => {
      const at = `${rel}:${lineOf(text, pos)}`;
      const target = layerOf(to);
      if (target !== null && LAYERS.indexOf(from) > LAYERS.indexOf(target))
        return [`${at}（${from} → ${target} の ${to}）`];
      const toArea = srcArea(to);
      if (fromArea === "web" && toArea !== null && !WEB_READS.has(toArea)) {
        if (typeOnly && WEB_READS_TYPES_ONLY.has(toArea)) return [];
        return [
          `${at}（画面 → src/${toArea} の ${to}${WEB_READS_TYPES_ONLY.has(toArea) ? "。型だけなら import type" : ""}）`,
        ];
      }
      if (fromArea === "worker" && toArea === "web") return [`${at}（Worker → 画面 の ${to}）`];
      return [];
    });
  });
}

describe("層の地図", () => {
  const files = repoImports().map(({ file, text, imports }) => ({
    rel: relFromRepo(file),
    text,
    imports: imports.map(({ to, pos, typeOnly }) => ({ to: relFromRepo(to), pos, typeOnly })),
  }));

  it("走査が空振りしていない", () => {
    expect(files.length).toBeGreaterThan(20);
    expect(files.flatMap((f) => f.imports).length).toBeGreaterThan(20);
    expect(files.map((f) => f.rel)).toEqual(
      expect.arrayContaining([
        "src/worker/index.ts",
        "src/web/main.tsx",
        "src/lib/collections.ts",
        "cloudflare.config.ts",
      ]),
    );
    const sample = (rel: string, to: string, typeOnly = false): SourceImports => ({
      rel,
      text: `import "./x";`,
      imports: [{ to, pos: 0, typeOnly }],
    });
    expect(
      layerOffenders([
        sample("src/lib/time.ts", "src/domain/order.ts"),
        sample("src/domain/order.ts", "src/db/client.ts"),
        sample("src/db/orders.ts", "src/durable/seat-section.ts"),
        sample("src/durable/seat-section.ts", "src/worker/index.ts"),
        sample("src/worker/index.ts", "tests/lib/sources.ts"),
        sample("src/web/main.tsx", "src/db/client.ts"),
        sample("src/web/api.ts", "src/worker/index.ts"),
        sample("src/worker/index.ts", "src/web/App.tsx"),
        sample("server.ts", "src/lib/time.ts"),
        sample("src/util/x.ts", "src/lib/time.ts"),
      ]),
    ).toEqual([
      "src/lib/time.ts:1（土台 → ドメイン の src/domain/order.ts）",
      "src/domain/order.ts:1（ドメイン → 外とのつなぎ の src/db/client.ts）",
      "src/db/orders.ts:1（外とのつなぎ → Durable Objects の src/durable/seat-section.ts）",
      "src/durable/seat-section.ts:1（Durable Objects → 入口 の src/worker/index.ts）",
      "src/worker/index.ts:1（入口 → 道具 の tests/lib/sources.ts）",
      "src/web/main.tsx:1（画面 → src/db の src/db/client.ts）",
      "src/web/api.ts:1（画面 → src/worker の src/worker/index.ts。型だけなら import type）",
      "src/worker/index.ts:1（Worker → 画面 の src/web/App.tsx）",
      "server.ts:1（層の地図に無い置き場）",
      "src/util/x.ts:1（層の地図に無い置き場）",
    ]);
    expect(
      layerOffenders([
        sample("src/worker/index.ts", "src/durable/seat-section.ts"),
        sample("src/durable/seat-section.ts", "src/db/orders.ts"),
        sample("src/payments/stripe.ts", "src/domain/order.ts"),
        sample("src/domain/order.ts", "src/lib/time.ts"),
        sample("src/web/main.tsx", "src/domain/order.ts"),
        sample("src/web/api.ts", "src/worker/index.ts", true),
        sample("src/lib/time.test.ts", "tests/lib/sources.ts"),
        sample("cloudflare.config.ts", "src/worker/index.ts"),
        sample("tests/layers.test.ts", "src/lib/time.ts"),
      ]),
    ).toEqual([]);
  });

  it("下の層から上の層への import・地図に無い置き場・画面から読めない置き場への import が無い", () => {
    expect(
      layerOffenders(files),
      "上の層へ向かう import は、共通の部分を下の層へ移して向きをそろえる。新しい置き場は tests/layers.test.ts の地図と docs/design/architecture.md に足す",
    ).toEqual([]);
  });
});
