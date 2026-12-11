/**
 * 1ファイルの行数の上限（コメント・空行を除いて数える）と、既存の超過を増やさない天井の台帳。
 *
 * エージェントは1ファイルへ継ぎ足しがちで、大きなファイルは読むたびのトークン・編集の精度・
 * worktree どうしの衝突に効く。数え方は組み込みの `max-lines` を上限0で走らせて受け取る
 * （書き写すと eslint の版が変わったときに食い違う）。コメントを数えないのは、「コメントを消して収める」を
 * いちばん安い逃げ道にしないため。1行に詰める逃げ道は整形の道具で塞ぐ。
 *
 * 台帳（max-lines-ledger.ts）に載ったファイルは天井まで。上限以下になった・天井を下げられるときも落とし、
 * 台帳を減る方向にだけ動かす（黙って通すと、減らした分を次の誰かがまた増やせる）。
 * 台帳のキーが消えたファイルを指していないかは eslint から見えないので、max-lines.test.ts が見る。
 */
import { relative } from "node:path";
import type { Rule } from "eslint";
import { builtinRules } from "eslint/use-at-your-own-risk";

/** 上限（コメント・空行を除いた行数）。 */
export const MAX_LINES = 400;

/** 台帳の天井の刻み。行数をこの単位で切り上げた値を天井にする。 */
export const CEILING_STEP = 50;

/** 行数から天井を決める。 */
export function ceilingFor(lines: number): number {
  return Math.ceil(lines / CEILING_STEP) * CEILING_STEP;
}

export interface MaxLinesOptions {
  readonly max: number;
  /** 台帳のキーの起点（リポジトリの根）。 */
  readonly root: string;
  /** 相対パス → 天井。 */
  readonly ledger: Readonly<Record<string, number>>;
}

export type Verdict =
  | { readonly messageId: "exceed"; readonly data: { lines: number; max: number } }
  | { readonly messageId: "overCeiling"; readonly data: { lines: number; ceiling: number } }
  | { readonly messageId: "removeFromLedger"; readonly data: { lines: number; max: number } }
  | { readonly messageId: "lowerCeiling"; readonly data: { lines: number; ceiling: number; next: number } };

/** 行数・上限・台帳の天井（無ければ undefined）から、落とす理由を決める。通すなら null。 */
export function judge(lines: number, max: number, ceiling: number | undefined): Verdict | null {
  if (ceiling === undefined) return lines > max ? { messageId: "exceed", data: { lines, max } } : null;
  if (lines > ceiling) return { messageId: "overCeiling", data: { lines, ceiling } };
  if (lines <= max) return { messageId: "removeFromLedger", data: { lines, max } };
  const next = ceilingFor(lines);
  return next < ceiling ? { messageId: "lowerCeiling", data: { lines, ceiling, next } } : null;
}

const LEDGER = "scripts/eslint/max-lines-ledger.ts";

/** 組み込みの max-lines。eslint が持っているはずのもので、無ければ設定を読む時点で落とす。 */
function builtinMaxLines(): Rule.RuleModule {
  const rule = builtinRules.get("max-lines");
  if (rule === undefined) throw new Error("eslint の組み込みルール max-lines が見つからない");
  return rule;
}

export const maxLinesRule: Rule.RuleModule = {
  meta: {
    type: "suggestion",
    schema: [
      {
        type: "object",
        properties: {
          max: { type: "integer", minimum: 1 },
          root: { type: "string" },
          ledger: { type: "object", additionalProperties: { type: "integer", minimum: 1 } },
        },
        required: ["max", "root", "ledger"],
        additionalProperties: false,
      },
    ],
    messages: {
      exceed:
        "コメント・空行を除いて {{lines}} 行で、上限 {{max}} 行を超えた。意味の切れ目（ドメイン・役割・操作のまとまり）で別ファイルへ割る",
      overCeiling: `{{lines}} 行で、台帳（${LEDGER}）の天井 {{ceiling}} 行を超えた。足すものを別ファイルへ出す（天井を上げるのは最後の手段で、理由を PR に書く）`,
      removeFromLedger: `{{lines}} 行で上限 {{max}} 行以下になった。${LEDGER} から外す`,
      lowerCeiling: `{{lines}} 行になった。${LEDGER} の天井を {{ceiling}} から {{next}} に下げる`,
    },
  },
  create(context) {
    const [options] = context.options as [MaxLinesOptions];
    const rel = relative(options.root, context.filename).split("\\").join("/");
    let lines = 0;
    const counter = builtinMaxLines().create(
      Object.create(context, {
        options: { value: [{ max: 0, skipComments: true, skipBlankLines: true }] },
        report: {
          value: (d: { data?: { actual?: unknown } }) => {
            lines = Number(d.data?.actual ?? 0);
          },
        },
      }) as Rule.RuleContext,
    );
    return {
      "Program:exit"(node: Parameters<NonNullable<Rule.RuleListener["Program:exit"]>>[0]) {
        counter["Program:exit"]?.(node);
        const verdict = judge(lines, options.max, options.ledger[rel]);
        if (verdict) context.report({ loc: { line: 1, column: 0 }, ...verdict });
      },
    };
  },
};
