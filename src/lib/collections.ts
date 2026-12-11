/**
 * 配列と集まりの土台の道具。DB にも React にも Workers にも依存しない（画面と Worker の両方から読む）。
 */

/**
 * 区分値の判定。`v` が `values` のどれかなら、`v` を区分値の型に絞る。
 *
 * `(VALUES as readonly string[]).includes(v)` の後に `v as T` と書く形は、許可値を足し引きしても型で落ちない。
 * 判定はこの1本に寄せ、その形は eslint（scripts/eslint/restricted-syntax.ts の ALLOWED_VALUES）が落とす。
 * JSON・トークンの中身を確かめるため `unknown` も受ける。
 */
export function isAllowed<T extends string>(values: readonly T[], v: unknown): v is T {
  return (values as readonly unknown[]).includes(v);
}
