import { readFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../scripts/worktree/git.ts";
import { prCreateFlags, outgoingPieces } from "./lib/gh.ts";
import { workTreeOf } from "./lib/repo.ts";
import { firstTimeInSession } from "./lib/rules.ts";
import { positionalArgs, verbOf, type SimpleCommand } from "./lib/shell.ts";

export function prChecklist(commands: readonly SimpleCommand[], session: string | undefined): string | undefined {
  for (const command of commands) {
    const [group, action] = positionalArgs(command);
    if (verbOf(command) !== "gh" || group !== "pr" || action !== "create" || !command.cwd) continue;
    const root = workTreeOf(command.cwd)?.root;
    if (!root) continue;
    const body = outgoingPieces(
      command,
      command.cwd,
      commands.flatMap((c) => c.stdinTexts),
    );
    if (body.some((p) => /^\s*[-*]?\s*押した操作[：:]\s*\S/m.test(p.text.replace(/<!--[\s\S]*?-->/g, "")))) continue;
    const flags = prCreateFlags(command.argv);
    if (flags.repo) continue;
    try {
      const files = git(root, [
        "diff",
        "--name-only",
        `origin/${flags.base ?? "main"}...${flags.head ?? "HEAD"}`,
        "--",
        "src/web",
      ]);
      if (!files.split("\n").some((path) => path && !/\.test\.[tj]sx?$/.test(path))) continue;
    } catch {
      // 比べる先を取得できない場合もテンプレートは案内できる。
    }
    const section = readFileSync(join(root, ".github/pull_request_template.md"), "utf8")
      .match(/^## 押して確かめたこと\s*\n[\s\S]*?(?=^## |(?![\s\S]))/m)?.[0]
      ?.trim();
    if (section && firstTimeInSession([{ name: "verify-before-pr", body: section, paths: [] }], session).length)
      return section;
  }
  return undefined;
}
