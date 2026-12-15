import { join } from "node:path";
import { expect, it } from "vitest";
import { REPO_ROOT } from "../../tests/lib/sources.ts";
import { untypedEslint } from "./testing.ts";

const eslint = untypedEslint();

it.each([
  ["<form />", "scan/raw-form"],
  ['<button type="submit" />', "scan/raw-submit"],
  ["<dialog />", "scan/raw-dialog"],
  ['<div role="dialog" />', "scan/raw-dialog"],
  ['<input onKeyDown={e=>{if(e.key==="Enter") run()}}/>', "scan/ime-enter"],
  ["<h1>公演</h1>", "scan/raw-heading"],
  ['<div className="actions" />', "scan/raw-actions"],
  ["<p>購入できます。</p>", "scan/page-prose"],
  ["window.confirm('確認')", "no-restricted-properties"],
  ["alert('確認')", "no-restricted-globals"],
])("購入画面の素の書き方 %s を部品に寄せる", async (snippet, rule) => {
  const [report] = await eslint.lintText("export const example = " + snippet, {
    filePath: join(REPO_ROOT, "src/web/pages/sample.tsx"),
  });
  expect(report?.messages.map((message) => message.ruleId)).toContain(rule);
});
