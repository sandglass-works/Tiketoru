/**
 * ランタイムの版とパッケージマネージャを1か所で決めていることを固定する。
 *
 * - Node の版の正は `.nvmrc`（メジャーだけ）。`engines.node`・`devEngines.runtime` をそれに合わせ、CI は版を書かずに
 *   `devEngines.runtime` から入れる（.github/actions/setup/action.yml）。Dockerfile を置いたら `FROM node:<メジャー>` に合わせる。
 * - パッケージマネージャは pnpm だけ（`packageManager` に版を固定）。他の lockfile を置かない。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT, trackedTextFiles } from "./lib/sources.ts";

interface PackageJson {
  readonly packageManager?: unknown;
  readonly engines?: { readonly node?: unknown };
  readonly devEngines?: { readonly runtime?: { readonly name?: unknown; readonly version?: unknown } };
}

export interface ToolchainInput {
  readonly nvmrc: string;
  readonly packageJson: PackageJson;
  /** コミットされうるファイル（相対パスと中身）。 */
  readonly files: readonly { readonly rel: string; readonly text: string }[];
}

const FOREIGN_LOCKFILES = new Set(["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb"]);

/** 版の決め方の食い違いを並べる。 */
export function toolchainMismatches({ nvmrc, packageJson, files }: ToolchainInput): string[] {
  const out: string[] = [];
  const major = /^(\d+)\s*$/.exec(nvmrc)?.[1];
  if (major === undefined) return [`.nvmrc がメジャーの数字だけでない: ${JSON.stringify(nvmrc)}`];
  const next = String(Number(major) + 1);

  const engines = packageJson.engines?.node;
  const range = typeof engines === "string" ? /^>=(\d+)\.\d+\.\d+ <(\d+)$/.exec(engines) : null;
  if (range?.[1] !== major || range[2] !== next) {
    out.push(`engines.node が .nvmrc（${major}）の範囲 ">=${major}.x.y <${next}" でない: ${String(engines)}`);
  }
  const runtime = packageJson.devEngines?.runtime;
  if (runtime?.name !== "node" || typeof runtime.version !== "string" || !runtime.version.startsWith(`^${major}.`)) {
    out.push(`devEngines.runtime が node の ^${major}.x.y でない: ${JSON.stringify(runtime)}`);
  }
  if (typeof packageJson.packageManager !== "string" || !/^pnpm@\d+\.\d+\.\d+$/.test(packageJson.packageManager)) {
    out.push(`packageManager が pnpm@<版> でない: ${String(packageJson.packageManager)}`);
  }

  for (const { rel, text } of files) {
    const name = rel.split("/").at(-1) ?? rel;
    if (FOREIGN_LOCKFILES.has(name)) out.push(`${rel}（pnpm 以外の lockfile）`);
    if (name === ".node-version" || name === ".tool-versions") out.push(`${rel}（Node の版を .nvmrc の外で決めている）`);
    if (rel.startsWith(".github/")) {
      if (/actions\/setup-node@/.test(text)) out.push(`${rel}（setup-node で版を決めている。devEngines.runtime から入れる）`);
      if (/\bnode-version\b/.test(text)) out.push(`${rel}（node-version を書いている）`);
    }
    if (/(^|\/)Dockerfile[^/]*$/.test(rel)) {
      for (const [, tag] of text.matchAll(/^FROM\s+node:(\S+)/gim)) {
        if (!tag?.startsWith(`${major}`) || /^\d/.test(tag.slice(major.length))) {
          out.push(`${rel}（FROM node:${tag} が .nvmrc の ${major} でない）`);
        }
      }
    }
  }
  return out;
}

describe("ランタイムの版とパッケージマネージャ", () => {
  const files = trackedTextFiles();

  it("走査が空振りしていない", () => {
    expect(files.map((f) => f.rel)).toEqual(expect.arrayContaining(["pnpm-lock.yaml", ".github/workflows/ci.yml"]));
    const good: ToolchainInput = {
      nvmrc: "24\n",
      packageJson: {
        packageManager: "pnpm@10.0.0",
        engines: { node: ">=24.1.0 <25" },
        devEngines: { runtime: { name: "node", version: "^24.1.0" } },
      },
      files: [
        { rel: "pnpm-lock.yaml", text: "" },
        { rel: ".github/workflows/ci.yml", text: "uses: ./.github/actions/setup" },
        { rel: "Dockerfile", text: "FROM node:24-slim" },
      ],
    };
    expect(toolchainMismatches(good)).toEqual([]);
    expect(
      toolchainMismatches({
        nvmrc: "24",
        packageJson: {
          packageManager: "npm@10.0.0",
          engines: { node: ">=22.0.0 <23" },
          devEngines: { runtime: { name: "node", version: "^22.0.0" } },
        },
        files: [
          { rel: "web/package-lock.json", text: "" },
          { rel: "yarn.lock", text: "" },
          { rel: ".node-version", text: "24" },
          { rel: ".github/workflows/ci.yml", text: "- uses: actions/setup-node@v4\n  with:\n    node-version: 24" },
          { rel: "Dockerfile", text: "FROM node:240\nFROM node:22-slim" },
        ],
      }),
    ).toHaveLength(10);
    expect(toolchainMismatches({ ...good, nvmrc: "v24.1" })).toEqual([expect.stringContaining(".nvmrc")]);
  });

  it("Node の版は .nvmrc に合い、pnpm 以外の lockfile が無い", () => {
    const input: ToolchainInput = {
      nvmrc: readFileSync(join(REPO_ROOT, ".nvmrc"), "utf8"),
      packageJson: JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as PackageJson,
      files,
    };
    expect(toolchainMismatches(input), "版の正は .nvmrc。engines・devEngines・CI・Dockerfile をそれに合わせる").toEqual([]);
  });
});
