/**
 * 1ファイルで決まる書き方の禁止の台帳。走査テストではなく lint に置く（分担は docs/testing.md）。
 *
 * 組み込みの `no-restricted-syntax` を項目ごとに別名（`scan/<名前>`）で登録する。同じルール名の設定は後に書いた方が
 * 前を上書きして足し合わさないので、1つの名前に全部を載せると、範囲ごとに使う組を並べ直すことになり、項目ごとの例外も持てない。
 *
 * restricted-syntax.test.ts が、見本で「全形を拾い、許す形は通す」ことと、`ignores` に名指ししたファイルに
 * その項目が実際に当たる（例外が要る）ことを確かめる。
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

/** 台帳の1項目。`files`・`ignores` は eslint の glob。 */
export interface RestrictedItem {
  /** `scan/<名前>` のルール名になる。 */
  readonly name: string;
  readonly files: readonly string[];
  /** 例外。ファイルを名指しするときは、その項目が実際に当たるものだけ（テストが確かめる）。 */
  readonly ignores?: readonly string[];
  readonly selectors: readonly RestrictedSyntax[];
}

const TESTS = ["**/*.test.ts", "**/*.test.tsx"];

const web = ["src/web/**/*.tsx"];
const parts = ["src/web/components/parts.tsx"];
function uiRule(name: string, selectors: string[], owners: string[], message: string): RestrictedItem {
  return { name, files: web, ignores: [...owners, ...TESTS], selectors: each(message, selectors) };
}

export const RESTRICTED: readonly RestrictedItem[] = [
  uiRule("raw-form", ["JSXOpeningElement[name.name='form']"], parts, "Form で送信する"),
  uiRule(
    "raw-submit",
    ["JSXOpeningElement[name.name='button']:has(JSXAttribute[name.name='type'][value.value='submit'])"],
    parts,
    "SubmitButton を使う",
  ),
  uiRule("raw-actions", ["JSXAttribute[name.name='className'][value.value='actions']"], parts, "ActionRow を使う"),
  uiRule(
    "raw-dialog",
    ["JSXOpeningElement[name.name='dialog']", "JSXAttribute[name.name='role'][value.value=/^(alert)?dialog$/]"],
    ["src/web/components/feedback.tsx"],
    "ModalShell を使う",
  ),
  uiRule(
    "ime-enter",
    ["JSXAttribute[name.name='onKeyDown']:has(Literal[value='Enter']):not(:has(Identifier[name='isComposing']))"],
    [],
    "変換中の Enter を isComposing で除く",
  ),
  uiRule("raw-heading", ["JSXOpeningElement[name.name=/^h[1-6]$/]"], [], "Heading に意味と見出しを渡す"),
  {
    name: "page-prose",
    files: ["src/web/pages/**/*.tsx"],
    selectors: each("説明は理由付きの Note に集め、共通文言を参照する", [
      "JSXText[value=/。|(?:です|ます)\\s*$/]",
      "JSXAttribute > Literal[value=/。/]",
      "JSXExpressionContainer > Literal[value=/。/]",
    ]),
  },

  {
    name: "browser-language",
    files: ["**/*.{ts,tsx,mts}"],
    selectors: each("画面確認と同じ言語設定を scripts/browser/config.ts から渡す", [
      "CallExpression[callee.object.name=/^(?:chromium|firefox|webkit)$/][callee.property.name='launch']:not(:has(Identifier[name='launchLanguage']))",
      "CallExpression[callee.property.name='newContext']:not(:has(Identifier[name='contextLanguage']))",
    ]),
  },
  {
    name: "direct-role",
    files: ["src/**/*.{ts,tsx}"],
    selectors: each(
      "認可は can を通す",
      ["left", "right"].map((side) => `BinaryExpression[operator=/^[!=]==?$/][${side}.property.name='role']`),
    ),
  },
  {
    name: "allowed-values",
    files: ["**/*.{ts,tsx,mts}"],
    // 寄せ先そのものの中だけは、禁じた形で書く。
    ignores: ["src/lib/collections.ts"],
    selectors: ALLOWED_VALUES,
  },
  {
    name: "script-args",
    files: ["scripts/**/*.ts"],
    ignores: TESTS,
    selectors: SCRIPT_ARGS,
  },
];
