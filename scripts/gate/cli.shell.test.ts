import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { tokenHash } from "../../src/db/member-auth.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { expect, it } from "vitest";
import { z } from "zod";
import { issueQr, ticketKeys } from "../../src/worker/ticket-keys.ts";
import { scanInput } from "../../src/domain/ticket-qr.ts";
import { childEnv } from "../../tests/lib/child-env.ts";

// #56: 修正前のキューでは手元の約8倍（20秒で打ち切り / 2.53秒）かかり、sync 単体も4秒で打ち切られた。
// 修正後の手元の混雑時は子が最大0.91秒。8倍の約7.3秒に余裕を取り、端末 CLI の起動だけ12秒まで待つ。
const CLI_TIMEOUT_MS = 12_000;

it("端末 CLI が初期設定し、読取を永続化して送信失敗後も同じ ID で同期する", async ({ task }) => {
  const operations: string[] = [];
  task.meta.gateOperations = operations;
  async function timed<T>(name: string, call: () => Promise<T>): Promise<T> {
    const started = performance.now();
    try {
      return await call();
    } finally {
      operations.push(`${name} ${Math.round(performance.now() - started)}ms`);
    }
  }
  const root = await mkdtemp(join(tmpdir(), "gate-cli-"));
  const performanceId = crypto.randomUUID();
  const script = join(import.meta.dirname, "cli.ts");
  function cli(args: string[], input = "", setup = false) {
    const nodeArgs = setup ? [] : ["--env-file=scratch/gate/device.env"];
    return new Promise<string>((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [...nodeArgs, script, ...args],
        { cwd: root, env: childEnv(), timeout: CLI_TIMEOUT_MS },
        (error, output) => {
          if (error?.killed) reject(new Error(`${args[0]} を打ち切り（制限 ${CLI_TIMEOUT_MS}ms）`, { cause: error }));
          else if (error) reject(error);
          else resolve(output);
        },
      );
      child.stdin?.end(input);
    });
  }
  try {
    await timed("setup", () => cli(["setup", "--performance", performanceId], "", true));
    // このテストが空の一時ディレクトリに発行した設定で、Worker と端末を別プロセスとして扱う。
    const serverSettings = parseEnv(await readFile(join(root, "scratch/gate/worker.env"), "utf8"));
    const raw = serverSettings["TICKET_KEYS"];
    const qr = await issueQr(raw, { ticketId: crypto.randomUUID(), performanceId });
    const { jwks } = ticketKeys(raw);
    const received: string[] = [];
    const [device] = z
      .tuple([z.object({ deviceId: z.uuid(), hash: z.string() })])
      .parse(JSON.parse(serverSettings["GATE_DEVICES"] ?? ""));
    const server = createServer((req, res) => {
      if (req.url === "/api/gate/keys") return void res.end(JSON.stringify(jwks));
      const [prefix, token] = req.headers.authorization?.split(".") ?? [];
      if (
        req.url !== "/api/gate/scans" ||
        prefix !== "Bearer " + device.deviceId ||
        !token ||
        tokenHash(token) !== device.hash
      )
        return void res.writeHead(401).end();
      void text(req)
        .then((input) => {
          received.push(input);
          if (received.length === 1) return void res.writeHead(503).end();
          const { scans } = z.object({ scans: z.array(scanInput) }).parse(JSON.parse(input));
          res.end(JSON.stringify({ results: scans.map(({ scanId }) => ({ scanId, result: "accepted" })) }));
        })
        .catch(() => res.writeHead(400).end());
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("端末の接続先が必要です");
      const run = (command: string, qr = "") =>
        timed(command, () => cli([command, "--origin", "http://127.0.0.1:" + address.port], qr));
      await run("keys");
      await expect(run("read", qr)).resolves.toContain("読取を受け付けました");
      await expect(run("read", qr)).rejects.toThrow("読取済み");
      await expect(run("sync")).rejects.toThrow("503");
      await expect(run("sync")).resolves.toContain("accepted");
      await expect(run("sync")).resolves.toBe("");
      expect(received).toHaveLength(2);
      expect(received[0]).toBe(received[1]);
    } finally {
      await timed("HTTP 終了", () => server[Symbol.asyncDispose]());
    }
  } finally {
    await timed("ファイル削除", () => rm(root, { recursive: true, force: true }));
  }
  // 7回の起動・HTTP・後片づけは手元で最大2.64秒。8倍の約21秒にキューの負荷変動を見込む。
}, 60_000);
