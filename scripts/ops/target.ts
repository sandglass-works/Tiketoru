import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { LOCAL_DATABASE } from "../db/settings.ts";
import { readDevPort } from "../worktree/layout.ts";

export function settlementQueues(worker: string) {
  return { payments: worker + "-payment-events", outbox: worker + "-outbox" };
}

export function opsTarget(port: number | undefined, address: string) {
  if (!port || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("割当ポートのある worktree で実行してください");
  const dbPort = Number(/^127\.0\.0\.1:(\d+)$/.exec(address)?.[1]);
  if (!(dbPort > 0 && dbPort <= 65535)) throw new Error("この作業場所の Compose の DB を確認できません");
  const worker = "tiketoru-ops-" + port;
  return { mode: "development", port, worker, database: LOCAL_DATABASE, dbPort, queues: settlementQueues(worker) };
}

export type OpsTarget = ReturnType<typeof opsTarget>;

export function localTarget() {
  const address = execFileSync("docker", ["compose", "port", "postgres", "5432"], { encoding: "utf8", timeout: 10000 });
  const target = opsTarget(readDevPort(process.cwd()), address.trim());
  const connectionString = "postgresql://tiketoru_app:unused@127.0.0.1:" + target.dbPort + "/" + target.database;
  const override = process.env["CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE"];
  if (override !== undefined && override !== connectionString)
    throw new Error("Hyperdrive と Compose の接続先が違います");
  return { target, connectionString };
}

export function verifyTarget(expected: OpsTarget, received: unknown) {
  if (!isDeepStrictEqual(expected, received)) throw new Error("演習用の Worker・DB・キューの組が違います");
  return expected;
}
