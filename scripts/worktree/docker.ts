/** Compose の片づけ。プロジェクト名は他のクローンと重なるので、停止中も含む全コンテナの作業場所を照合する。 */
import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { say } from "./git.ts";
import { homeOf } from "./layout.ts";

const PROJECT = "com.docker.compose.project";
const FILTER = ["--filter", `label=${PROJECT}`];
const LABEL = `{{json (.Label "${PROJECT}")}}`;
const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
const container = z.tuple([z.string(), z.string().regex(/^[0-9a-f]+$/), z.string()]);
const volume = z.tuple([z.string(), name]);
const image = z.tuple([z.string(), z.string().regex(/^(sha256:)?[0-9a-f]+$/), z.array(z.string()).nullable()]);

function docker(cwd: string, args: string[], env = process.env): string[] {
  const output = execFileSync("docker", args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: args[0] === "compose" ? 60_000 : 10_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return output.split("\n").filter(Boolean);
}

// ラベルはパスに空白や改行があっても区切りと混ざらないよう、必要な項目だけ JSON で受け取る。
function containers(cwd: string) {
  const format = `[${LABEL},{{json .ID}},{{json (.Label "${PROJECT}.working_dir")}}]`;
  return docker(cwd, ["container", "ls", "-a", "--no-trunc", ...FILTER, "--format", format]).map((line) =>
    container.parse(JSON.parse(line)),
  );
}

function volumes(cwd: string) {
  return docker(cwd, ["volume", "ls", ...FILTER, "--format", `[${LABEL},{{json .Name}}]`]).map((line) =>
    volume.parse(JSON.parse(line)),
  );
}

function images(cwd: string) {
  const ids = new Set(docker(cwd, ["image", "ls", "--no-trunc", "-q", ...FILTER]));
  if (!ids.size) return [];
  const format = `[{{json (index .Config.Labels "${PROJECT}")}},{{json .Id}},{{json .RepoTags}}]`;
  return docker(cwd, ["image", "inspect", "--format", format, ...ids]).map((line) => image.parse(JSON.parse(line)));
}

/** Compose がディレクトリ名から付ける既定名。 */
function projectOf(path: string): string {
  return basename(path)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .replace(/^[-_]+/, "");
}

/** Git が削除できると確かめた後、まだ worktree があるうちに呼ぶ。親の Compose ファイルは拾わない。 */
export function downWorktree(main: string, path: string): void {
  const file = join(path, "compose.yaml");
  const project = projectOf(path);
  const warn = (why: string) => say("wt:rm", `Docker の分が残った: ${project}（${why}）`);
  if (path === main || !project || project === projectOf(main)) return warn("本体と区別できない");
  try {
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
    const owners = containers(path).filter(([p]) => p === project);
    if (owners.some(([, , dir]) => dir !== path)) return warn("同名のコンテナの作業場所が一致しない");
    const hasResources = (kind: string) =>
      docker(path, [kind, "ls", "-q", "--filter", `label=${PROJECT}=${project}`]).length > 0;
    if (!owners.length && (hasResources("volume") || hasResources("image"))) {
      return warn("コンテナがなく持ち主が分からない");
    }
    docker(path, ["compose", "down", "--rmi", "local", "-v", "--remove-orphans"], {
      ...process.env,
      COMPOSE_PROJECT_NAME: project,
      COMPOSE_FILE: file,
      COMPOSE_DISABLE_ENV_FILE: "1",
    });
  } catch {
    warn("Docker に接続できないか Compose の片づけに失敗した");
  }
}

interface Resources {
  containers: string[];
  dirs: Set<string>;
  images: string[];
  volumes: string[];
}

function inventory(main: string) {
  const projects = new Map<string, Resources>();
  function get(project: string): Resources {
    const existing = projects.get(project);
    if (existing) return existing;
    const resources: Resources = { containers: [], dirs: new Set(), images: [], volumes: [] };
    projects.set(project, resources);
    return resources;
  }
  for (const [project, id, dir] of containers(main)) {
    get(project).containers.push(id);
    get(project).dirs.add(dir);
  }
  for (const [project, id] of volumes(main)) get(project).volumes.push(id);
  for (const [project, id, tags] of images(main)) {
    // 複数のタグや任意の名前で共有されているイメージには触らない。
    if (tags?.length && (tags.length !== 1 || !tags[0]?.startsWith(`${project}-`) || !tags[0].endsWith(":latest")))
      continue;
    get(project).images.push(id);
  }
  return projects;
}

const log = (message: string) => say("wt:prune", message);

function cleanProject(
  main: string,
  project: string,
  resources: Resources,
  dryRun: boolean,
  locked: ReadonlySet<string>,
): void {
  const { containers: ids, dirs, images, volumes } = resources;
  const short = (id: string) => id.replace(/^sha256:/, "").slice(0, 12);
  const list = [
    `Docker ${project}`,
    ids.length && `コンテナ ${ids.map(short).join(" ")}`,
    images.length && `イメージ ${images.map(short).join(" ")}`,
    volumes.length && `ボリューム ${volumes.join(" ")}`,
  ]
    .filter(Boolean)
    .join(" / ");
  const [dir] = dirs;
  if (dirs.size !== 1 || !dir) return log(`残す ${list}: 持ち主が不明か同名の作業場所が複数ある`);
  // 置き場の直下だけ。似た接頭辞・途中の ..・本体と同じプロジェクト名は対象にしない。
  const home = homeOf(main);
  if (dirname(dir) !== home || join(home, basename(dir)) !== dir) return;
  if (projectOf(dir) !== project || project === projectOf(main))
    return log(`残す ${list}: プロジェクト名を確認できない`);
  // 壊れたリンクも「ある」。権限不足などで見えない場合は例外のまま残す。
  if (locked.has(dir)) return log(`残す ${list}: worktree がロックされている`);
  if (lstatSync(dir, { throwIfNoEntry: false })) return;
  if (dryRun) return log(`消す予定: ${list}`);
  docker(main, ["container", "rm", "-f", ...ids]);
  // コンテナを消すと持ち主の証拠も消える。片方が使用中でももう片方を片づける。
  const failed: string[] = [];
  for (const [type, targets, args] of [
    ["volume", volumes, []],
    ["image", images, ["--no-prune"]],
  ] as const) {
    if (!targets.length) continue;
    try {
      docker(main, [type, "rm", ...args, ...targets]);
    } catch {
      failed.push(type);
    }
  }
  if (failed.length) log(`Docker の分が残った: ${list}（${failed.join("・")} の削除に失敗した）`);
  else log(`消した: ${list}`);
}

/** ブランチ・PR・Git の登録が残っていなくても、コンテナが示す削除済み worktree を探す。 */
export function pruneDocker(main: string, dryRun: boolean, locked: ReadonlySet<string>): void {
  try {
    for (const [project, resources] of inventory(main)) {
      try {
        cleanProject(main, project, resources, dryRun, locked);
      } catch {
        log(`Docker の分が残った: ${project}（作業場所の確認か削除に失敗した）`);
      }
    }
  } catch {
    log("Docker の分が残った: Docker に接続できないか一覧を取得できない");
  }
}
