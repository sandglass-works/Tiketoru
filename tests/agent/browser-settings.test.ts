import { describe, expect, it } from "vitest";
import { read, settings } from "./helpers.ts";

describe("画面確認の入口", () => {
  it("両クライアントが同じプロジェクトの MCP を起動する", () => {
    const config = JSON.parse(read(".mcp.json")) as { mcpServers: { playwright: { args: string[] } } };
    const command = config.mcpServers.playwright;
    expect(command.args).toContain("scripts/browser/cli.ts");
    expect(read(".codex/config.toml")).toContain("[mcp_servers.playwright]");
    expect(read(".codex/config.toml")).toContain("scripts/browser/cli.ts");
    expect(settings().permissions.allow).toContain("mcp__playwright__browser_close");
    expect(settings().permissions.deny).toContain("Read(./screenshots/**/*.png)");
    expect(settings().permissions.deny).toContain("Read(./.playwright-mcp/**/*.yml)");
    expect(JSON.parse(read(".claude/settings.json")).enabledPlugins["playwright@claude-plugins-official"]).toBe(false);
    expect(settings().hooks["Stop"]?.length).toBeGreaterThan(0);
    for (const event of ["PreToolUse", "PostToolUse"]) {
      expect(
        settings().hooks[event]?.some((entry) =>
          new RegExp(entry.matcher ?? "^$").test("mcp__playwright__browser_navigate"),
        ),
      ).toBe(true);
    }
  });
  it("Claude Code はプロジェクトの playwright だけを名前で承認する", () => {
    const approvals = JSON.parse(read(".claude/settings.json")) as {
      enabledMcpjsonServers?: string[];
      enableAllProjectMcpServers?: boolean;
    };
    expect(approvals.enabledMcpjsonServers).toEqual(["playwright"]);
    expect(approvals.enableAllProjectMcpServers).not.toBe(true);
  });
  it("画面確認・撮影・片づけの手順が見つかる", () => {
    expect(read("CLAUDE.md")).toMatch(/verify-ui.*browser_close.*コミット/);
    expect(read(".claude/skills/verify-ui/SKILL.md")).toContain("pnpm dev:stop");
    expect(read(".github/pull_request_template.md")).toContain("## 押して確かめたこと");
  });
});
