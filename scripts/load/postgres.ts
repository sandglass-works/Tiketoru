import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { prepareLocalRole, withClient } from "../db/local.ts";
import { runMigrations } from "../db/migrate.ts";
import { LOCAL_DATABASE } from "../db/settings.ts";

const execute = promisify(execFile);
const docker = async (...args: string[]) => (await execute("docker", args, { timeout: 90_000 })).stdout.trim();

/** S7 で一時停止してよいのは、この試験が起動したコンテナだけ。 */
export async function withTrialPostgres<T>(run: (interrupt: () => Promise<void>) => Promise<T>) {
  const container = await docker(
    "run",
    "--rm",
    "-d",
    "-p",
    "127.0.0.1::5432",
    "-e",
    "POSTGRES_HOST_AUTH_METHOD=trust",
    "-e",
    "POSTGRES_DB=" + LOCAL_DATABASE,
    "postgres:17-alpine",
  );
  // dev ランタイムの異常終了でも、自分が起こしたコンテナを残さない。
  const cleanup = () => {
    spawnSync("docker", ["rm", "-f", container], { stdio: "ignore", timeout: 15_000 });
  };
  process.once("exit", cleanup);
  try {
    const address = await docker("port", container, "5432/tcp");
    const port = z
      .string()
      .regex(/^127\.0\.0\.1:\d+$/)
      .parse(address)
      .split(":")[1];
    if (!port) throw new Error("専用 DB のポートを取得できません");
    process.env["PGHOST"] = "127.0.0.1";
    process.env["PGPORT"] = port;
    process.env["CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE"] =
      "postgresql://tiketoru_app:unused@127.0.0.1:" + port + "/" + LOCAL_DATABASE;
    for (let i = 0; i < 30; i++) {
      try {
        await docker("exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "postgres");
        break;
      } catch (error) {
        if (i === 29) throw error;
        await sleep(1000);
      }
    }
    await withClient(LOCAL_DATABASE, async (client) => {
      await prepareLocalRole(client);
      await runMigrations(client);
    });
    return await run(async () => {
      await docker("pause", container);
      try {
        await sleep(30_000);
      } finally {
        await docker("unpause", container);
      }
    });
  } finally {
    await docker("rm", "-f", container);
    process.off("exit", cleanup);
  }
}
