/**
 * 行数の上限（max-lines.ts）を超えている既存のファイルと、その天井（50行単位で切り上げ）。減る方向にだけ動かす。
 * 割るときは1ファイル1PR・挙動を変えず、元のファイルを再輸出の入口として残す。
 */
export const MAX_LINES_LEDGER: Readonly<Record<string, number>> = {};
