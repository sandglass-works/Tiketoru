import { describe, expect, it } from "vitest";
import { CliArgsError, parseCliArgs } from "./args.ts";

const SPEC = {
  options: { "dry-run": { type: "boolean" }, org: { type: "string" } },
  usage: "使い方: pnpm x [--dry-run] [--org <値>]",
} as const;

describe("parseCliArgs", () => {
  it("知っているオプションを読み、= を含む値も切らない", () => {
    expect(parseCliArgs(["--dry-run", "--org=a=b"], SPEC).values).toEqual({ "dry-run": true, org: "a=b" });
    expect(parseCliArgs(["--org", "x"], SPEC).values).toEqual({ org: "x" });
  });

  it.each([
    [["--dryrun"], "知らないオプション"],
    [["--dry_run"], "知らないオプション"],
    [["--org"], "値の渡し方"],
    [["--org", "--dry-run"], "値の渡し方"],
    [["extra"], "オプション以外の引数"],
  ])("打ち間違い %j は何もせずに落ちる", (argv, message) => {
    expect(() => parseCliArgs(argv, SPEC)).toThrow(CliArgsError);
    expect(() => parseCliArgs(argv, SPEC)).toThrow(message);
  });

  it("誤りの文言に使えるオプションと使い方を出す", () => {
    expect(() => parseCliArgs(["--x"], SPEC)).toThrow("--dry-run / --org <値>");
    expect(() => parseCliArgs(["--x"], SPEC)).toThrow(SPEC.usage);
  });

  it("位置引数は許したときだけ受け付ける", () => {
    expect(parseCliArgs(["a", "b"], { ...SPEC, allowPositionals: true }).positionals).toEqual(["a", "b"]);
  });
});
