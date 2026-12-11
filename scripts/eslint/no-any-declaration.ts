import type { Rule } from "eslint";
import ts from "typescript";

export const noAnyDeclaration: Rule.RuleModule = {
  meta: {
    type: "problem",
    schema: [],
    messages: { any: "宣言した値の型が any です。外部の値は unknown で受け、使う前に型を絞ってください。" },
  },
  create(context) {
    const { program } = context.sourceCode.parserServices as { program: ts.Program };
    const checker = program.getTypeChecker();
    return {
      Program() {
        const source = program.getSourceFile(context.filename);
        if (source === undefined) throw new Error("TypeScript の構文木を取得できませんでした");

        // 分割代入は個々の束縛名で調べる。省略形のキーと値も同じ宣言として1回だけ報告する。
        function visit(decl: ts.Node): void {
          if (
            (ts.isVariableDeclaration(decl) ||
              ts.isBindingElement(decl) ||
              ts.isParameter(decl) ||
              ts.isPropertyDeclaration(decl) ||
              ts.isPropertySignature(decl) ||
              ts.isPropertyAssignment(decl) ||
              ts.isTypeAliasDeclaration(decl)) &&
            !ts.isArrayBindingPattern(decl.name) &&
            !ts.isObjectBindingPattern(decl.name) &&
            (checker.getTypeAtLocation(decl.name).flags & ts.TypeFlags.Any) !== 0
          ) {
            context.report({
              loc: {
                start: context.sourceCode.getLocFromIndex(decl.name.getStart()),
                end: context.sourceCode.getLocFromIndex(decl.name.end),
              },
              messageId: "any",
            });
          }
          ts.forEachChild(decl, visit);
        }
        visit(source);
      },
    };
  },
};
