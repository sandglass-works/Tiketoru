import { devOrigin } from "../../../scripts/browser/config.ts";
import { workTreeOf } from "../lib/repo.ts";
import type { Check } from "../lib/types.ts";

function urls(value: unknown): string[] {
  if (typeof value === "string") return value.match(/\b(?:https?|wss?|file|ftp):\/\/[^\s'"`<>)}\]]+/gi) ?? [];
  if (value && typeof value === "object") return Object.values(value).flatMap(urls);
  return [];
}

export const browserOriginCheck: Check = ({ tool, toolInput, cwd }) => {
  if (!tool.startsWith("mcp__playwright__") || tool === "mcp__playwright__browser_close") return;
  const tree = workTreeOf(cwd);
  if (!tree) return;
  const origin = devOrigin(tree.root, tree.isMainClone);
  const candidates = urls(toolInput);
  if (typeof toolInput["url"] === "string") candidates.push(toolInput["url"]);
  for (const candidate of candidates) {
    if (URL.canParse(candidate) && new URL(candidate).origin === origin) continue;
    return `画面確認には、この作業場所の ${origin}/ を開いてください。`;
  }
  return undefined;
};
