/**
 * 子プロセスの起こし方の決まり（tests/lib/child-env.ts）を固定する。
 *
 * - 同期の呼び出し（`execFileSync`・`spawnSync`・`execSync`）には必ず `timeout` を付ける。
 *   イベントループごと止まるので vitest の打ち切りが効かず、git のフックやゲートの中では何も言わずに固まる。
 * - テストから起こす子には `env` を渡す（`childEnv()`）。手元のセッションや git のフックの env（`GIT_DIR` など）を
 *   そのまま引き継ぐと、テストの結果が実行した人の環境で変わる。
 */
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { sourceTexts } from "./lib/sources.ts";

const SYNC = new Set(["execFileSync", "spawnSync", "execSync"]);
const ANY = new Set([...SYNC, "execFile", "spawn", "exec", "fork"]);

/** 決まりを破った呼び出しを `相対パス:行（理由）` で返す。`node:child_process` から import した名前だけを見る。 */
export function childProcessViolations(rel: string, text: string): string[] {
  const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
  const imported = new Set<string>();
  for (const stmt of source.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    if (!/^(node:)?child_process$/.test(stmt.moduleSpecifier.text)) continue;
    const named = stmt.importClause?.namedBindings;
    if (named && ts.isNamedImports(named)) {
      for (const el of named.elements) if (ANY.has((el.propertyName ?? el.name).text)) imported.add(el.name.text);
    }
  }
  const isTest = rel.startsWith("tests/") || /\.test\.tsx?$/.test(rel);
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && imported.has(node.expression.text)) {
      const name = node.expression.text;
      const options = node.arguments.find((a) => ts.isObjectLiteralExpression(a));
      const keys = new Set(
        (options && ts.isObjectLiteralExpression(options) ? options.properties : []).flatMap((p) =>
          p.name !== undefined && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? [p.name.text] : [],
        ),
      );
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      if (SYNC.has(name) && !keys.has("timeout")) out.push(`${rel}:${line}（${name} に timeout が無い）`);
      if (isTest && !keys.has("env")) out.push(`${rel}:${line}（${name} に env が無い）`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

describe("子プロセスの起こし方", () => {
  const files = sourceTexts({ roots: ["tests", "scripts", ".claude/hooks"], ext: ["ts"], includeTests: true });

  it("走査が空振りしていない", () => {
    expect(files.filter((f) => f.text.includes("node:child_process")).length).toBeGreaterThan(5);
    const bad = [
      'import { execFileSync, spawn } from "node:child_process";',
      'execFileSync("git", ["status"], { encoding: "utf8" });',
      'spawn("bash", [], { timeout: 1 });',
    ].join("\n");
    expect(childProcessViolations("tests/x.test.ts", bad)).toEqual([
      "tests/x.test.ts:2（execFileSync に timeout が無い）",
      "tests/x.test.ts:2（execFileSync に env が無い）",
      "tests/x.test.ts:3（spawn に env が無い）",
    ]);
    expect(childProcessViolations("scripts/x.ts", bad)).toEqual(["scripts/x.ts:2（execFileSync に timeout が無い）"]);
    const good = [
      'import { execFileSync as run } from "node:child_process";',
      'run("git", [], { env: childEnv(), timeout: CHILD_TIMEOUT_MS });',
      "/re/.exec(s);",
    ].join("\n");
    expect(childProcessViolations("tests/x.test.ts", good)).toEqual([]);
  });

  it("同期の呼び出しに timeout があり、テストの子に env を渡している", () => {
    expect(
      files.flatMap(({ rel, text }) => childProcessViolations(rel, text)),
      "テストは childEnv() と CHILD_TIMEOUT_MS（tests/lib/child-env.ts）を渡す。スクリプトは用途に合う打ち切りを書く",
    ).toEqual([]);
  });
});
