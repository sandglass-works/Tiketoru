/**
 * GitHub 側の設定（ruleset・リポジトリ設定・セキュリティ・Actions の権限）を、docs/github-settings.md の表と突き合わせる部品。
 *
 * 文書の `` `<キー>: <JSON の値>` `` を期待値として読み、API で読んだ値（Snapshot）の同じキーと比べる。
 * 文書が正で、GitHub の画面で変えたら同じ PR で文書も直す。API を叩く入口は check.ts。ここは通信しない（テストで見る）。
 *
 * - 表に書いたキーは全部比べる。API に無いキーは「読めない」として落とす（打ち間違いで黙って緑にしない）。
 * - 表に無い ruleset と、表に無いルールの種類が API にあれば落とす（画面で足したものの記録漏れ）。
 */
import { isDeepStrictEqual } from "node:util";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** 照合する値の入口。キーの先頭の語がこれのどれか。 */
const ROOTS = ["repo", "security", "actions", "rulesets"] as const;

export interface Expectation {
  readonly key: string;
  readonly value: Json;
  /** 文書の行番号（1始まり）。 */
  readonly line: number;
}

/** ruleset を「ルールの種類 → 中身」の形にしたもの。ルールの並び順に依らずキーで引けるようにする。 */
export interface NormalizedRuleset {
  readonly target: Json;
  readonly enforcement: Json;
  readonly bypass_actors: Json;
  readonly ref_name: Json;
  readonly rules: Record<string, Json>;
}

export interface Snapshot {
  readonly repo: Json;
  readonly security: Json;
  readonly actions: Json;
  readonly rulesets: Record<string, NormalizedRuleset>;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** API の ruleset 1つ（GET repos/{owner}/{repo}/rulesets/{id}）を NormalizedRuleset にする。 */
export function normalizeRuleset(raw: unknown): { name: string; ruleset: NormalizedRuleset } {
  if (!isObject(raw) || typeof raw["name"] !== "string" || !Array.isArray(raw["rules"])) {
    throw new Error(`ruleset の形が想定と違う: ${JSON.stringify(raw)}`);
  }
  const rules: Record<string, Json> = {};
  const entries: readonly unknown[] = raw["rules"];
  for (const rule of entries) {
    if (!isObject(rule) || typeof rule["type"] !== "string")
      throw new Error(`ルールの形が想定と違う: ${JSON.stringify(rule)}`);
    rules[rule["type"]] = (rule["parameters"] ?? {}) as Json;
  }
  const conditions = isObject(raw["conditions"]) ? raw["conditions"] : {};
  return {
    name: raw["name"],
    ruleset: {
      target: (raw["target"] ?? null) as Json,
      enforcement: (raw["enforcement"] ?? null) as Json,
      bypass_actors: (raw["bypass_actors"] ?? null) as Json,
      ref_name: (conditions["ref_name"] ?? null) as Json,
      rules,
    },
  };
}

/** 文書から `` `<入口>.<キー>: <JSON>` `` を全部読む。JSON として読めない値・同じキーの2回目は例外にする。 */
export function readExpectations(markdown: string): Expectation[] {
  const pattern = new RegExp(String.raw`\`((?:${ROOTS.join("|")})\.[\w.\-]+): ([^\`]+)\``, "g");
  const out: Expectation[] = [];
  const seen = new Set<string>();
  markdown.split("\n").forEach((text, i) => {
    for (const [, key, raw] of text.matchAll(pattern)) {
      if (key === undefined || raw === undefined) continue;
      let value: Json;
      try {
        value = JSON.parse(raw) as Json;
      } catch {
        throw new Error(`${i + 1}行目: ${key} の値が JSON として読めない: ${raw}`);
      }
      if (seen.has(key)) throw new Error(`${i + 1}行目: ${key} を2回書いている`);
      seen.add(key);
      out.push({ key, value, line: i + 1 });
    }
  });
  return out;
}

/** `a.b.c` の形のキーで値を引く。途中で無ければ undefined。 */
export function lookup(root: Json, key: string): Json | undefined {
  let current: Json | undefined = root;
  for (const part of key.split(".")) {
    if (!isObject(current) || !(part in current)) return undefined;
    current = current[part];
  }
  return current;
}

export interface Comparison {
  /** 食い違い・読めないキー・記録漏れ。空なら一致。 */
  readonly problems: string[];
  /** 比べたキーの数。 */
  readonly compared: number;
}

/** 期待値と API の値を比べる。 */
export function compareSettings(expectations: readonly Expectation[], snapshot: Snapshot): Comparison {
  const problems: string[] = [];
  const root = snapshot as unknown as Json;
  for (const { key, value, line } of expectations) {
    const actual = lookup(root, key);
    if (actual === undefined)
      problems.push(`${line}行目 ${key}: API の値に無い（キーの打ち間違いか、API の形が変わった）`);
    else if (!isDeepStrictEqual(actual, value)) {
      problems.push(`${line}行目 ${key}: 文書 ${JSON.stringify(value)} ／ GitHub ${JSON.stringify(actual)}`);
    }
  }
  const keys = expectations.map((e) => e.key);
  for (const [name, ruleset] of Object.entries(snapshot.rulesets)) {
    if (!keys.some((k) => k.startsWith(`rulesets.${name}.`))) {
      problems.push(`ruleset ${name} が文書に無い（画面で足したなら表に書く。要らないなら消す）`);
      continue;
    }
    for (const type of Object.keys(ruleset.rules)) {
      if (
        !keys.some((k) => k === `rulesets.${name}.rules.${type}` || k.startsWith(`rulesets.${name}.rules.${type}.`))
      ) {
        problems.push(`ruleset ${name} のルール ${type} が文書に無い`);
      }
    }
  }
  return { problems, compared: expectations.length };
}
