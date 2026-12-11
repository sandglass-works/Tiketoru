/**
 * tsconfig を読み、リポジトリのソースの import をテストから見るための部品（層の地図・循環の走査用）。
 *
 * 対象ファイルは tsc 自身の解決（include / exclude）に聞き、import の行き先も tsc の解決器で決める。
 * 設定ファイルや import の文字列を自分で解釈しない（解釈が tsc と食い違ったときに気付けない）。テスト専用。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { REPO_ROOT } from "./sources.ts";

/**
 * 型検査に使う tsconfig。Worker 側・画面・Workers の上のテスト・画面のテスト・道具の5つで、リポジトリのソースを全部覆う。
 * 全部が `pnpm typecheck` で回り、ソースが1つ残らずどれかに入ることは tests/typecheck-coverage.test.ts が見る。
 *
 * 道具（tsconfig.json）を最後に置く。eslint の型情報（eslint.config.ts）は、ファイルが見つかるまでこの順に型のプログラムを
 * 作るので、Node・vitest・eslint の型を抱えた重い道具のプログラムを先に作ると、アプリのファイル1つを lint するだけで
 * 約6倍かかる（CI でテストが打ち切りに当たった）。道具とアプリの tsconfig は同じファイルを持たないので、順番で結果は変わらない。
 */
export const TSCONFIGS = [
  "tsconfig.worker.json",
  "tsconfig.web.json",
  "tsconfig.workers-test.json",
  "tsconfig.browser-test.json",
  "tsconfig.json",
] as const;

/** tsconfig を解決した結果（対象ファイル・コンパイラオプション）。 */
export function parseTsconfig(name: string): ts.ParsedCommandLine {
  const file = path.join(REPO_ROOT, name);
  const parsed = ts.getParsedCommandLineOfConfigFile(
    file,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (d) => {
        throw new Error(`${name} を読めない: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`);
      },
    },
  );
  if (parsed === undefined) throw new Error(`${name} を読めない`);
  return parsed;
}

/** リポジトリ自身のソースか（依存・型定義・生成物を除く）。 */
export function isRepoSource(file: string): boolean {
  return !file.includes("node_modules") && !file.endsWith(".d.ts");
}

/** 頂点からの相対パス（区切りは `/`）。 */
export function relFromRepo(file: string): string {
  return path.relative(REPO_ROOT, file).split(path.sep).join("/");
}

export interface ImportEdge {
  /** 行き先（リポジトリの中のファイルの絶対パス）。 */
  readonly to: string;
  /** 書いてある位置。 */
  readonly pos: number;
  /** 型だけの import（`import type`・`export type … from`）。実行時のコードには残らない。 */
  readonly typeOnly: boolean;
}

/** 1ファイルの import。 */
export interface FileImports {
  readonly file: string;
  readonly text: string;
  readonly imports: readonly ImportEdge[];
}

/** ソースに書かれた import の指定子を、型だけかどうかと一緒に拾う（import・export … from・動的 import・require）。 */
export function importSpecifiers(file: string, text: string): { specifier: string; pos: number; typeOnly: boolean }[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: { specifier: string; pos: number; typeOnly: boolean }[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      const allNamedTypeOnly =
        named !== undefined &&
        ts.isNamedImports(named) &&
        named.elements.length > 0 &&
        named.elements.every((e) => e.isTypeOnly);
      const typeOnly = clause !== undefined && (clause.isTypeOnly || (clause.name === undefined && allNamedTypeOnly));
      found.push({ specifier: node.moduleSpecifier.text, pos: node.getStart(), typeOnly });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      found.push({ specifier: node.moduleSpecifier.text, pos: node.getStart(), typeOnly: node.isTypeOnly });
    } else if (ts.isCallExpression(node)) {
      const [arg] = node.arguments;
      const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if ((isImport || isRequire) && arg !== undefined && ts.isStringLiteral(arg)) {
        found.push({ specifier: arg.text, pos: node.getStart(), typeOnly: false });
      }
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      found.push({ specifier: node.argument.literal.text, pos: node.getStart(), typeOnly: true });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/**
 * tsconfig の対象のソースごとに、リポジトリの中へ向かう import を返す（依存パッケージへのものは落とす）。
 * 1つのファイルが複数の tsconfig に入るときは、先に並べた tsconfig の解決で見る。
 */
export function repoImports(): FileImports[] {
  const seen = new Map<string, FileImports>();
  for (const name of TSCONFIGS) {
    const parsed = parseTsconfig(name);
    const host = ts.createCompilerHost(parsed.options);
    const cache = ts.createModuleResolutionCache(REPO_ROOT, (f) => f, parsed.options);
    for (const fileName of parsed.fileNames.filter(isRepoSource)) {
      const file = path.resolve(fileName);
      if (seen.has(file)) continue;
      const text = readFileSync(file, "utf8");
      const imports = importSpecifiers(file, text).flatMap(({ specifier, pos, typeOnly }) => {
        const resolved = ts.resolveModuleName(specifier, file, parsed.options, host, cache).resolvedModule;
        if (!resolved || resolved.isExternalLibraryImport) return [];
        const to = path.resolve(resolved.resolvedFileName);
        return isRepoSource(to) ? [{ to, pos, typeOnly }] : [];
      });
      seen.set(file, { file, text, imports });
    }
  }
  return [...seen.values()];
}

/** 文字の位置から行番号（1始まり）。 */
export function lineOf(text: string, pos: number): number {
  return text.slice(0, pos).split("\n").length;
}
