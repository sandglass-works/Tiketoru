/**
 * `no-restricted-syntax` で落とす書き方。eslint.config.ts が範囲ごとに読み、restricted-syntax.test.ts が
 * 見本で「全形を拾い、許す形は通す」ことを確かめる。1ファイルで決まる判定なので、走査テストではなく lint に置く。
 */

export interface RestrictedSyntax {
  readonly selector: string;
  readonly message: string;
}

const each = (message: string, selectors: readonly string[]): RestrictedSyntax[] =>
  selectors.map((selector) => ({ selector, message }));

/**
 * 区分値の判定を `as` で黙らせる形。`includes` の結果は型ガードにならないので、通った値に `as T` を書くことになり、
 * 許可値を足し引きしても型で落ちない。
 */
export const ALLOWED_VALUES = each(
  "区分値の判定は isAllowed(VALUES, v)（src/lib/collections.ts）で行う。型ガードなので as が要らない",
  [
    // (VALUES as readonly string[]).includes(v)
    "CallExpression[callee.property.name='includes'][callee.object.type='TSAsExpression']",
    // VALUES.includes(raw) ? (raw as T) : null
    "ConditionalExpression[test.callee.property.name='includes'] > TSAsExpression.consequent",
    // if (VALUES.includes(s)) return s as T;
    "IfStatement[test.callee.property.name='includes'] > ReturnStatement.consequent > TSAsExpression.argument",
    "IfStatement[test.callee.property.name='includes'] > BlockStatement.consequent > ReturnStatement > TSAsExpression.argument",
  ],
);

/**
 * スクリプトの引数の手書き。知らないフラグを黙って捨てるので、`--dryrun` の打ち間違いで書き込みが走る。
 * `=` を含む値を `split("=")[1]` で切り捨てる。
 */
export const SCRIPT_ARGS = each("スクリプトの引数は cliArgs() / parseCliArgs()（scripts/lib/args.ts）で読む", [
  // process.argv を .slice(…) と [1]（入口の判定）以外で触る
  "MemberExpression[object.object.name='process'][object.property.name='argv']:not([property.name='slice']):not([property.value=1])",
  ":not(MemberExpression) > MemberExpression[object.name='process'][property.name='argv']",
  // フラグの文字列で探す・比べる（argv をどこから受け取ったかに依らず拾う）
  "CallExpression[callee.property.name=/^(includes|indexOf|lastIndexOf|startsWith)$/][arguments.0.value=/^--?([a-z]|$)/]",
  "BinaryExpression[operator=/^[!=]==?$/][right.value=/^--?[a-z]/]",
  "SwitchCase[test.value=/^--?[a-z]/]",
]);
