/**
 * Bash の入力を、実行される単純コマンドの並び（argv）に分ける。フックはすべてここを通して判定する。
 *
 * なぜ構文解析器（unbash）か:
 *   正規表現で `;` `&&` `|` を区切ると引用符の中でも切れ、PR 本文の `…; gh pr merge` やテスト用の文字列が
 *   別のコマンドの先頭に見えて止まる。解析すれば、引用符の中・ヒアドキュメントの本文は「データ」として残り、
 *   `$(…)`・サブシェル・パイプの先は「実行されるコマンド」として拾える。
 *
 * 判定する側の作法:
 *   - 動詞は argv の先頭（`sudo`・`env`・`exec` などの包みを剥がした後）だけを見る。
 *   - 引数は1つずつ比べる。argv を空白でつないで正規表現を当てない（検索語とパスの並びで誤検知する）。
 *   - 解析できない入力（閉じていない引用符など）は `undefined` を返す。呼ぶ側は素通りさせる。
 *
 * シェルへ流し込む本文（`bash <<EOF` の本文・`bash -c '…'`・`eval '…'`）は実行されるので、解析し直して中身も拾う。
 * 各コマンドが始まる場所（`cwd`）は、前にある `cd` を辿って決める（`cd x && git push` の push がどこで走るか）。
 */
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { forEachChild, parse } from "unbash";
import type { Command, SyntaxNode, Word } from "unbash";

export interface SimpleCommand {
  /** このコマンドを始める場所。移動先に展開が要るときは不明（`undefined`）。 */
  readonly cwd: string | undefined;
  /** 包みを剥がした後の argv（引用符を外した値）。 */
  readonly argv: readonly string[];
  /** argv の各要素が、引用符で始まる語だったか（`gh … --body "…"` の本文を見分ける）。 */
  readonly quoted: readonly boolean[];
  /** `>`・`<` などのリダイレクトの先（ファイル名）。 */
  readonly redirectTargets: readonly string[];
  /** このコマンドの標準入力へ流し込む本文（ヒアドキュメント・ヒアストリング）。`gh … --body-file -` の本文を見るため。 */
  readonly stdinTexts: readonly string[];
  /** 変数の代入（`HUSKY=0 git …`・`env HUSKY=0 …`・`export HUSKY=0`）。`NAME=VALUE` の形。 */
  readonly assignments: readonly string[];
}

const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);
/** これらの後ろに続く語が、実際に実行されるコマンド。 */
const WRAPPERS = new Set(["sudo", "env", "exec", "command", "nohup", "time", "nice", "builtin"]);
/** 再帰の深さの上限（`bash -c "bash -c '…'"` の入れ子）。 */
const MAX_DEPTH = 4;

/** コマンド文字列を単純コマンドの並びにする。`cwd` は入力 JSON の `cwd`。解析できなければ `undefined`。 */
export function commandsOf(source: string, cwd?: string): SimpleCommand[] | undefined {
  const out: SimpleCommand[] = [];
  return collect(source, 0, { cwd }, out) ? out : undefined;
}

interface Scope {
  cwd: string | undefined;
}

function collect(source: string, depth: number, scope: Scope, out: SimpleCommand[]): boolean {
  if (depth > MAX_DEPTH) return true;
  const script = parse(source);
  if (script.errors && script.errors.length > 0) return false;
  let ok = true;
  const walk = (node: SyntaxNode, current: Scope): void => {
    if (node.type === "Command") {
      // 引数やリダイレクトのコマンド置換は、そのコマンドが始まる前の場所を引き継ぐ。
      forEachChild(node, (child) => walk(child, current));
      const words: Word[] = [];
      if (node.name) words.push(node.name);
      for (const arg of node.args) if (arg.type === "Word") words.push(arg);
      const start = unwrapStart(words.map((w) => w.value));
      const rest = words.slice(start);
      const inShell = words.slice(0, start).every((w) => w.value === "command" || w.value === "builtin");
      const command = toSimple(node, words, start, current.cwd);
      if (command) {
        out.push(command);
        const evalHere = inShell && rest[0]?.value === "eval";
        for (const inner of shellBodies(command)) {
          ok = collect(inner, depth + 1, evalHere ? current : { ...current }, out) && ok;
        }
        if (inShell && rest[0]?.value === "cd") current.cwd = cdTarget(current.cwd, rest.slice(1));
      }
      return;
    }
    // ここから先で `cd` しても、外の場所は変わらない。
    const isolated =
      node.type === "Subshell" ||
      node.type === "CommandExpansion" ||
      node.type === "ArithmeticCommandExpansion" ||
      node.type === "ProcessSubstitution" ||
      node.type === "Function" ||
      node.type === "Coproc" ||
      (node.type === "Statement" && node.background);
    const local = isolated ? { ...current } : current;
    const pipeline = node.type === "Pipeline" && node.commands.length > 1;
    forEachChild(node, (child) => walk(child, pipeline ? { ...local } : local));
  };
  walk(script, scope);
  return ok;
}

/** 場所が不明でも、絶対パスなら解決できる。 */
export function resolveFrom(cwd: string | undefined, target: string): string | undefined {
  if (isAbsolute(target)) return resolve(target);
  return cwd === undefined ? undefined : resolve(cwd, target);
}

function cdTarget(cwd: string | undefined, args: readonly Word[]): string | undefined {
  const paths = args[0]?.value === "--" ? args.slice(1) : args;
  const word = paths[0];
  if (!word) return homedir();
  if (paths.length !== 1 || word.value === "-" || (args[0]?.value !== "--" && word.value.startsWith("-")))
    return undefined;
  // 変数・コマンド置換を含む行き先は、展開しないと分からない。
  const literal = (word.parts ?? []).every(
    (part) =>
      part.type === "Literal" ||
      part.type === "SingleQuoted" ||
      part.type === "AnsiCQuoted" ||
      (part.type === "DoubleQuoted" && part.parts.every((child) => child.type === "Literal")),
  );
  if (!literal) return undefined;
  if (word.text === "~" || word.text.startsWith("~/")) return resolve(homedir(), "." + word.value.slice(1));
  if (word.text.startsWith("~")) return undefined;
  return resolveFrom(cwd, word.value);
}

function toSimple(
  node: Command,
  words: readonly Word[],
  start: number,
  cwd: string | undefined,
): SimpleCommand | undefined {
  const redirectTargets: string[] = [];
  const stdinTexts: string[] = [];
  for (const r of node.redirects) {
    if (r.type === "Redirect" && r.target) redirectTargets.push(r.target.value);
    if (r.type === "HereDoc") stdinTexts.push(r.body.text);
    if (r.type === "HereString" && r.target) stdinTexts.push(r.target.value);
  }
  const assignments: string[] = [];
  for (const item of [...node.prefix, ...node.suffix]) if (item.type === "Assignment") assignments.push(item.text);
  const values = words.map((w) => w.value);
  assignments.push(...values.slice(0, start).filter((v) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(v)));
  if (start >= words.length)
    return redirectTargets.length > 0 || stdinTexts.length > 0 || assignments.length > 0
      ? { cwd, argv: [], quoted: [], redirectTargets, stdinTexts, assignments }
      : undefined;
  const rest = words.slice(start);
  return {
    cwd,
    argv: rest.map((w) => w.value),
    quoted: rest.map((w) => /^(["']|\$')/.test(w.text)),
    redirectTargets,
    stdinTexts,
    assignments,
  };
}

/** `sudo -u x env A=1 git …` の `git` の位置を返す。 */
function unwrapStart(values: readonly string[]): number {
  let i = 0;
  while (i < values.length) {
    const v = values[i] ?? "";
    const name = v.split("/").pop() ?? v;
    if (!WRAPPERS.has(name)) break;
    i += 1;
    // 包みのオプションと、env の NAME=VALUE を飛ばす。
    while (i < values.length) {
      const next = values[i] ?? "";
      if (next.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(next)) {
        i += 1;
        continue;
      }
      break;
    }
  }
  return i;
}

/** シェルへ流し込まれて実行される本文。 */
function shellBodies(command: SimpleCommand): string[] {
  const [verb, ...args] = command.argv;
  if (verb === undefined) return [];
  const name = verb.split("/").pop() ?? verb;
  if (name === "eval") return [args.join(" ")];
  if (!SHELLS.has(name)) return [];
  const bodies: string[] = [];
  const c = args.indexOf("-c");
  const script = c >= 0 ? args[c + 1] : undefined;
  if (script !== undefined) bodies.push(script);
  bodies.push(...command.stdinTexts);
  return bodies;
}

/** argv の先頭（パスを外したコマンド名）。 */
export function verbOf(command: SimpleCommand): string | undefined {
  const first = command.argv[0];
  return first === undefined ? undefined : (first.split("/").pop() ?? first);
}

/** argv の2語目以降のうち、`-` で始まらないもの（gh のサブコマンドの判定に使う）。 */
export function positionalArgs(command: SimpleCommand): string[] {
  return command.argv.slice(1).filter((a) => !a.startsWith("-"));
}

/**
 * git のサブコマンドとその後ろの引数。`git -C <dir> -c k=v --no-pager <sub> …` の前置きを飛ばす。
 * git でなければ `undefined`。
 */
export function gitSubcommand(
  command: SimpleCommand,
): { sub: string; args: string[]; dir: string | undefined } | undefined {
  if (verbOf(command) !== "git") return undefined;
  const argv = command.argv;
  let dir: string | undefined;
  let i = 1;
  while (i < argv.length) {
    const a = argv[i] ?? "";
    if (a === "-C") {
      dir = argv[i + 1];
      i += 2;
      continue;
    }
    if (["-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"].includes(a)) {
      i += 2;
      continue;
    }
    if (a.startsWith("-")) {
      i += 1;
      continue;
    }
    break;
  }
  const sub = argv[i];
  return sub === undefined ? undefined : { sub, args: argv.slice(i + 1), dir };
}

/** git のコマンドが働く場所（前にある `cd` と `git -C` を辿る）。不明なら `undefined`。 */
export function gitWorkDir(command: SimpleCommand, dir: string | undefined): string | undefined {
  return dir === undefined ? command.cwd : resolveFrom(command.cwd, dir);
}
