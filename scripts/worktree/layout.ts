/**
 * タスクごとの git worktree で、**名前から決まるもの**を1箇所で決める（置き場・ブランチ・待受ポート・持ち主の判定）。
 *
 * 作る側（create.ts・setup.ts）と消す側（remove.ts・prune.ts・dev-stop）が同じ名前から同じ置き場とブランチを
 * 導けないと、消し漏れか、他の作業場所の消しすぎになる。ここは純粋な関数だけを置き、git やプロセスには触らない。
 * 理由と全体の流れは docs/worktree.md。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** ブランチの種類（CLAUDE.md の「ブランチと PR」）。 */
export const KINDS = ["feat", "fix", "chore", "docs", "refactor", "test"] as const;
export type Kind = (typeof KINDS)[number];

/** 新しいブランチの向け先（GitHub Flow なので常にこれ）。 */
export const BASE_BRANCH = "main";

/** worktree の置き場（メインの作業場所からの相対。Claude Code の既定と同じ）。 */
export const HOME_REL = ".claude/worktrees";

/** その作業場所の dev サーバーの待受ポートを書くファイル（gitignore 済み。秘密ではないので読んでよい）。 */
export const PORT_FILE = ".dev-port";

/** worktree に割り当てるポートの範囲。メインの既定（Vite の 5173）と、その空きを探して進む先を避ける。 */
export const PORT_RANGE = { first: 5200, last: 5299 } as const;

/**
 * Workers の inspector（デバッガ）の待受ポートは、dev サーバーのポートからこれだけずらす（5200 → 9300）。
 * 既定の 9229 から空きを探す動きは、2つの dev サーバーを同時に起こすと同じポートを取り合って片方が落ちる。
 */
export const INSPECTOR_OFFSET = 4100;

/** メインの作業場所の dev サーバーの待受ポート（`.dev-port` が無いときの Vite の既定）。 */
export const MAIN_DEV_PORT = 5173;

export type ParsedName =
  /** 新しく始める（または既にあるブランチへ入る）タスク。 */
  | {
      readonly type: "task";
      readonly kind: Kind;
      readonly number: string;
      readonly dir: string;
      readonly branch: string;
    }
  /** 番号だけ。既にあるブランチ（`<種類>/<番号>-*`）へ入り直す。 */
  | { readonly type: "reenter"; readonly number: string; readonly dir: string }
  /** 番号の無い名前（サブエージェントの自動名など）。呼んだ側の HEAD から `wt/<名前>` を切る。 */
  | { readonly type: "free"; readonly dir: string; readonly branch: string }
  | { readonly type: "invalid"; readonly reason: string };

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const KIND_LIST = KINDS.join("・");

function isKind(value: string): value is Kind {
  return (KINDS as readonly string[]).some((k) => k === value);
}

/**
 * 名前（`EnterWorktree` の name・`pnpm wt:new` の引数）を読む。
 *
 *   chore-15-worktree / chore/15-worktree → chore/15-worktree（置き場は 15-worktree）
 *   15                                    → 既にある `<種類>/15-*` へ入り直す
 *   15-worktree                           → 種類が無いので止める（種類はコミットの中身と合わせて人かエージェントが選ぶ）
 *   agent-a1b2c3                          → wt/agent-a1b2c3
 */
export function parseName(raw: string): ParsedName {
  const name = raw.trim().replace(/^\/+/, "");
  if (name === "") return { type: "invalid", reason: "名前が空" };
  if (/^\d+$/.test(name)) return { type: "reenter", number: name, dir: name };
  const task = /^([a-z]+)[-/](\d+)-(.+)$/.exec(name);
  if (task) {
    const [, kind = "", number = "", slug = ""] = task;
    if (isKind(kind)) {
      if (!SLUG.test(slug)) return { type: "invalid", reason: `'${slug}' は英小文字・数字・- の短い名前にする` };
      return { type: "task", kind, number, dir: `${number}-${slug}`, branch: `${kind}/${number}-${slug}` };
    }
  }
  if (/^\d+-/.test(name) || task) {
    return { type: "invalid", reason: `種類が無い。'<種類>-${name}' の形にする（種類は ${KIND_LIST}）` };
  }
  const dir = name.replace(/[^A-Za-z0-9._-]/g, "-");
  return { type: "free", dir, branch: `wt/${dir}` };
}

/** ブランチ名に含まれる issue 番号（`<種類>/<番号>-…`）。無ければ `undefined`。 */
export function issueNumberOf(branch: string): string | undefined {
  const m = /^([a-z]+)\/(\d+)-/.exec(branch);
  return m && isKind(m[1] ?? "") ? m[2] : undefined;
}

/** worktree の置き場（メインの作業場所の中）。 */
export function homeOf(main: string): string {
  return join(main, HOME_REL);
}

/** 作業場所の `.dev-port` の値。無い・壊れているなら `undefined`。 */
export function readDevPort(root: string): number | undefined {
  let text: string;
  try {
    text = readFileSync(join(root, PORT_FILE), "utf8");
  } catch {
    return undefined;
  }
  const port = Number(text.trim());
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

/**
 * 範囲から、他の作業場所が持っていない・いま listen されていない（inspector の分も）ポートを選ぶ。埋まっていれば `undefined`
 * （既定のポートへ落とさない。落とすとメインと取り合う）。
 */
export function pickPort(claimed: ReadonlySet<number>, isListening: (port: number) => boolean): number | undefined {
  for (let port = PORT_RANGE.first; port <= PORT_RANGE.last; port += 1) {
    if (!claimed.has(port) && !isListening(port) && !isListening(port + INSPECTOR_OFFSET)) return port;
  }
  return undefined;
}

const inside = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);

/**
 * プロセスの cwd が、その作業場所のものか（dev サーバーの停止が止めてよい相手か）。
 * 置き場はメインの中にあるので、メインから見たときだけ置き場の中を他人として除く。
 * worktree から見ると自分自身が置き場の中にあるので、置き場の中かどうかだけで決めると自分まで他人になる。
 */
export function owns(root: string, main: string, cwd: string): boolean {
  if (!inside(cwd, root)) return false;
  return root !== main || !inside(cwd, homeOf(main));
}
