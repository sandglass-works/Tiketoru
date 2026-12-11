/**
 * スクリプトの引数を読む共通部品。`node:util` の `parseArgs` を `strict: true` で呼ぶ。
 *
 * `process.argv.includes("--dry-run")` の手書きは知らないフラグを黙って捨てるので、`--dryrun` と打ち間違えると
 * ドライランのつもりで書き込みが走る。ここを通すと、知らないオプション・値の抜け・余計な位置引数は何もせずに落ちる。
 * 手書きは eslint（scripts/eslint/restricted-syntax.ts の SCRIPT_ARGS）が落とす。
 */
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";

export class CliArgsError extends Error {
  override name = "CliArgsError";
}

export interface CliSpec<O extends ParseArgsOptionsConfig> {
  readonly options: O;
  /** 位置引数を受け付けるか。既定は受け付けない。 */
  readonly allowPositionals?: boolean;
  /** 誤りのときに出す使い方。 */
  readonly usage: string;
}

/** オプションの一覧を `--name <値>` / `--flag` の形で並べる（誤りの文言に出す）。 */
function describeOptions(options: ParseArgsOptionsConfig): string {
  const names = Object.entries(options).map(([name, o]) => (o.type === "string" ? `--${name} <値>` : `--${name}`));
  return names.length === 0 ? "なし" : names.join(" / ");
}

/** 引数を読む。誤りは CliArgsError を投げる（引数を読む関数をテストするときはこちら）。 */
export function parseCliArgs<const O extends ParseArgsOptionsConfig>(argv: readonly string[], spec: CliSpec<O>) {
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], options: spec.options, strict: true, allowPositionals: true });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    const usable = `使えるオプション: ${describeOptions(spec.options)}`;
    if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      throw new CliArgsError(`知らないオプションです（${usable}）\n${spec.usage}`, { cause: error });
    }
    if (code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") {
      throw new CliArgsError(`オプションの値の渡し方が違います（${usable}）\n${spec.usage}`, { cause: error });
    }
    throw error;
  }
  if (spec.allowPositionals !== true && parsed.positionals.length > 0) {
    throw new CliArgsError(`オプション以外の引数は受け付けません: ${parsed.positionals.join(" ")}\n${spec.usage}`);
  }
  return parsed;
}

/** スクリプト本体用。誤りなら何もせずに使い方を出して終了コード2で終わる。 */
export function cliArgs<const O extends ParseArgsOptionsConfig>(spec: CliSpec<O>) {
  try {
    return parseCliArgs(process.argv.slice(2), spec);
  } catch (error) {
    if (!(error instanceof CliArgsError)) throw error;
    console.error(`✗ ${error.message}`);
    process.exit(2);
  }
}
