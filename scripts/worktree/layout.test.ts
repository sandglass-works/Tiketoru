/** 名前から決まるもの（layout.ts）。git にもプロセスにも触らない純粋な関数だけ。 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  INSPECTOR_OFFSET,
  issueNumberOf,
  owns,
  parseName,
  pickPort,
  PORT_FILE,
  PORT_RANGE,
  readDevPort,
} from "./layout.ts";

describe("名前の読み方", () => {
  it.each([
    [
      "chore-15-worktree",
      { type: "task", kind: "chore", number: "15", dir: "15-worktree", branch: "chore/15-worktree" },
    ],
    ["fix/7-seat-lock", { type: "task", kind: "fix", number: "7", dir: "7-seat-lock", branch: "fix/7-seat-lock" }],
    ["15", { type: "reenter", number: "15", dir: "15" }],
    ["agent-a1b2c3", { type: "free", dir: "agent-a1b2c3", branch: "wt/agent-a1b2c3" }],
    ["wip/x y", { type: "free", dir: "wip-x-y", branch: "wt/wip-x-y" }],
  ])("%s", (name, expected) => {
    expect(parseName(name)).toEqual(expected);
  });

  it.each([
    ["種類が無い", "15-worktree", /種類が無い/],
    ["知らない種類", "hotfix-15-x", /種類が無い/],
    ["slug に英大文字", "feat-15-Seat", /英小文字/],
    ["空", "  ", /空/],
  ])("使えない名前（%s）", (_, name, reason) => {
    const parsed = parseName(name);
    expect(parsed.type).toBe("invalid");
    if (parsed.type === "invalid") expect(parsed.reason).toMatch(reason);
  });

  it("ブランチ名から issue 番号を取る（種類の無いブランチは番号を持たない）", () => {
    expect(issueNumberOf("feat/12-a")).toBe("12");
    expect(issueNumberOf("fix/12")).toBeUndefined();
    expect(issueNumberOf("wt/12-a")).toBeUndefined();
    expect(issueNumberOf("main")).toBeUndefined();
  });
});

describe("待受ポート", () => {
  it("他の作業場所が持っているものと、いま listen されているものを飛ばす", () => {
    const claimed = new Set([PORT_RANGE.first]);
    expect(pickPort(claimed, (p) => p === PORT_RANGE.first + 1)).toBe(PORT_RANGE.first + 2);
  });

  it("inspector の分（ずらしたポート）が listen されていても飛ばす", () => {
    expect(pickPort(new Set(), (p) => p === PORT_RANGE.first + INSPECTOR_OFFSET)).toBe(PORT_RANGE.first + 1);
  });

  it("範囲が埋まっていれば、既定のポートへ落とさず undefined", () => {
    expect(pickPort(new Set(), () => true)).toBeUndefined();
  });

  it("`.dev-port` を読む（無い・壊れているなら undefined）", () => {
    const dir = mkdtempSync(join(tmpdir(), "dev-port-"));
    expect(readDevPort(dir)).toBeUndefined();
    writeFileSync(join(dir, PORT_FILE), "5201\n");
    expect(readDevPort(dir)).toBe(5201);
    writeFileSync(join(dir, PORT_FILE), "x");
    expect(readDevPort(dir)).toBeUndefined();
  });
});

describe("持ち主の判定（dev サーバーの停止が止めてよい相手）", () => {
  const main = "/r/app";
  const wt = "/r/app/.claude/worktrees/1-a";

  it("メインから見ると、置き場の中の worktree は他人", () => {
    expect(owns(main, main, "/r/app/src")).toBe(true);
    expect(owns(main, main, wt)).toBe(false);
    expect(owns(main, main, "/r/app-other")).toBe(false);
  });

  it("worktree から見ると、自分の中は自分（置き場の中にいても他人にしない）", () => {
    expect(owns(wt, main, `${wt}/src`)).toBe(true);
    expect(owns(wt, main, "/r/app/src")).toBe(false);
    expect(owns(wt, main, "/r/app/.claude/worktrees/2-b")).toBe(false);
  });
});
