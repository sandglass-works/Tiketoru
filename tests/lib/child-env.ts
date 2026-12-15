/**
 * テストが子プロセスを起こすときの決めごと（引き継ぐ env と打ち切り）を1箇所に置く。
 *
 * なぜ env を1箇所で決めるか:
 *   手元のシェルやエージェントのセッションの env は、`pnpm test` → vitest → テストが起こす子プロセスまで
 *   そのまま引き継がれる。フックの挙動を変える env（`CLAUDE_PROJECT_DIR`・`HOOK_CLIENT`）や、
 *   git のフックが入れるリポジトリ指定（`GIT_DIR` など）が混ざると、テストの結果が実行した人の環境で変わる。
 *   たとえば git のフックから走ると `GIT_DIR` が入り、テストが一時ディレクトリで叩いた git が
 *   このリポジトリに当たる。
 *
 * 規約:
 *   テストから子プロセスを起こすなら env は `childEnv()` を通し、同期で起こすなら `timeout` を省略しない。
 *
 * テスト専用。アプリのコードから import しない。
 */

/** エージェントのセッションが入れる env。残すとフックが「セッションの場所」を見て、テストの場所を見ない。 */
const AGENT_SESSION_ENV_KEYS = ["CLAUDE_PROJECT_DIR", "HOOK_CLIENT"] as const;

/** git がフックを呼ぶときに入れる、リポジトリを指す env（`git rev-parse --local-env-vars` の一覧）。 */
const GIT_REPO_ENV_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_GRAFT_FILE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_SHALLOW_FILE",
] as const;

/** 子プロセスへ渡す env。上の2種を落としてから `overrides` を載せる（テストが明示した値が勝つ）。 */
export function childEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [...AGENT_SESSION_ENV_KEYS, ...GIT_REPO_ENV_KEYS]) delete env[key];
  return { ...env, ...overrides };
}

/**
 * テストが同期で起こす子プロセスの打ち切り。
 *
 * `execFileSync` / `spawnSync` はワーカーのイベントループごと止めるので、vitest の `testTimeout` は
 * 同期呼び出しが返るまで効かない。詰まった子を vitest より先に落としてコマンド名を出すため、
 * 子の制限は親の `testTimeout`（既定 5 秒）より短くする。
 */
export const CHILD_TIMEOUT_MS = 4_000;

// #56: wt:new は git を複数回起動する。キューで最大2053ms、手元の最大687msの8倍は約5.5秒。
// 親が30秒待つ worktree のテストで、この子だけ8秒まで待つ。
export const WT_NEW_TIMEOUT_MS = 8_000;
