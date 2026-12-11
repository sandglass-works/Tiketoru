import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { browserConfig, devOrigin, prepareConfig, profileOf } from "./config.ts";
import { browserPids, processRows, sessionChildren } from "./processes.ts";

it("dry-run は書かず、通常の準備は冪等。ツリーごとに origin とプロファイルが分かれる", () => {
  const root = mkdtempSync(join(tmpdir(), "browser-test-"));
  try {
    expect(() => devOrigin(root, false)).toThrow(/ポート/);
    const origin = devOrigin(root, true);
    const plan = prepareConfig(root, origin, true);
    expect(existsSync(plan.path)).toBe(false);
    expect(prepareConfig(root, origin, false).changed).toBe(true);
    expect(prepareConfig(root, origin, false).changed).toBe(false);
    expect(JSON.parse(readFileSync(plan.path, "utf8"))).toMatchObject({
      imageResponses: "omit",
      network: { allowedOrigins: [origin] },
      browser: {
        userDataDir: profileOf(root),
        launchOptions: { headless: true, channel: "chromium-headless-shell" },
        contextOptions: { locale: "ja-JP", timezoneId: "Asia/Tokyo" },
      },
    });
    expect(browserConfig(root + "2", origin).browser.userDataDir).not.toBe(profileOf(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("ブラウザ本体の実プロファイルを完全一致で選び、別のセッション・子プロセス・新しいものを除く", () => {
  const root = "/tmp/work tree";
  const profile = "--user-data-dir=" + profileOf(root);
  const bin = "/opt/Chromium Test/chrome-headless-shell";
  const rows = processRows(
    [
      "10 1 01:02:03 /bin/claude --arg",
      "11 10 20:01 /bin/codex --arg",
      "12 11 01:00 /bin/hook",
      `13 11 1-02:03:04 ${bin} --headless ${profile}`,
      `14 13 50:51 ${bin} ${profile} --type=renderer`,
      `15 11 20:00 ${bin} ${profile}-other`,
      `16 10 01:00 ${bin} ${profile}`,
      `17 10 01:00:00 /bin/bash -c echo '${profile}'`,
    ].join("\n"),
  );
  expect(browserPids(rows, root, 1800)).toEqual([13]);
  expect(rows.find((row) => row.pid === 13)?.seconds).toBe(93784);
  expect(sessionChildren(rows, 12)).toEqual(new Set([11, 12, 13, 14, 15]));
  expect(sessionChildren(rows, 100)).toEqual(new Set());
});
