import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { createServer } from "vite";
import { z } from "zod";
import { inspectSales } from "../../src/db/load-integrity.ts";
import { withClient } from "../db/local.ts";
import { LOCAL_DATABASE } from "../db/settings.ts";
import { cliArgs } from "../lib/args.ts";
import { readDevPort } from "../worktree/layout.ts";
import { trialMember, trialSale } from "./fixture.ts";
import { readMetrics } from "./metrics.ts";
import { withTrialPostgres } from "./postgres.ts";
import { sampleDatabase } from "./db-samples.ts";
import { verifyRun } from "./verify.ts";

const { values } = cliArgs({
  options: { scenario: { type: "string", default: "s3" }, profile: { type: "string", default: "small" } },
  usage: "pnpm load [--scenario s2|s3|s5|s6-delay|s6-loss|s7|s8-payment|s8-mail|s9] [--profile small|hot100|double]",
});
const scenario = z
  .enum(["s2", "s3", "s5", "s6-delay", "s6-loss", "s7", "s8-payment", "s8-mail", "s9"])
  .parse(values.scenario);
const profile = z.enum(["small", "hot100", "double"]).parse(values.profile);
if ((profile === "hot100" && scenario !== "s3") || (profile === "double" && scenario !== "s5"))
  throw new Error("hot100 は S3、double は S5 の比較用です");
const port = readDevPort(process.cwd());
if (!port) throw new Error("割当ポートのある worktree で実行してください");
const origin = "http://127.0.0.1:" + port;
const version = execFileSync("k6", ["version"], { timeout: 5000, encoding: "utf8" }).trim();
const rate = profile === "hot100" ? 8 : profile === "double" ? 4 : 2;
const seconds = profile === "hot100" ? 30 : 4;
const number = rate * seconds;
const hotSeats = profile === "hot100" ? 100 : 1;
const abort = new AbortController();
process.once("SIGINT", () => abort.abort());
process.once("SIGTERM", () => abort.abort());
const signal = abort.signal;

process.env["TIKETORU_LOAD_TEST"] = "1";
process.env["TIKETORU_LOAD_SCENARIO"] = scenario;
process.env["MOCK_PAYMENT_OPTIONS"] = JSON.stringify({
  notificationDelayMs: scenario === "s7" ? 15_000 : scenario === "s6-delay" ? 30_000 : 0,
  notificationLoss: scenario === "s6-loss" ? 1 : 0,
});
process.env["PAYMENT_LIMITS"] = JSON.stringify({ perSecond: rate * 4, capacity: number, concurrent: number });

await withTrialPostgres(async (interruptDatabase) => {
  const server = await createServer({
    server: { watch: null, hmr: false, port, host: "127.0.0.1", strictPort: true, open: false },
  });
  try {
    await server.listen();
    const ready = await fetch(origin + "/api/load/ready", { signal: AbortSignal.timeout(15000), redirect: "error" });
    const info = z.object({ loadTest: z.literal(true), reconciliation: z.boolean() }).parse(await ready.json());
    if (!info.reconciliation && (scenario === "s6-loss" || scenario === "s8-payment"))
      throw new Error("このシナリオには #34 の注文照合が必要です");
    await withClient(LOCAL_DATABASE, async (client) => {
      const db = drizzle(client);
      const trial = await trialSale(db, number * 2, undefined, scenario === "s2" ? 5000 : 0);
      const members = [];
      for (let i = 0; i < number; i++) {
        signal.throwIfAborted();
        members.push(await trialMember(db));
      }
      const scratch = resolve("scratch/load");
      await mkdir(scratch, { recursive: true });
      const output = await mkdtemp(join(scratch, scenario + "-"));
      const points = join(output, "k6.ndjson");
      console.log("結果の置き場:", output);
      const privateDir = await mkdtemp(join(tmpdir(), "ticket-load-"));
      let exit: number | null;
      let databaseSamples: Awaited<ReturnType<typeof sampleDatabase>> | undefined;
      try {
        const input = join(privateDir, "trial.json");
        await writeFile(
          input,
          JSON.stringify({ ...trial, scenario, port, tokens: members.map((m) => m.token), rate, seconds, hotSeats }),
          { mode: 0o600 },
        );
        const child = spawn(
          "k6",
          [
            "run",
            "--no-usage-report",
            "--out",
            "json=" + points,
            "-e",
            "TRIAL_FILE=" + input,
            "scripts/load/scenario.js",
          ],
          { stdio: "inherit", signal },
        );
        const sampling = new AbortController();
        const done = once(child, "close")
          .then(([code]: unknown[]) => z.number().int().nullable().parse(code))
          .finally(() => sampling.abort());
        const [code, samples] = await Promise.all([
          done,
          scenario === "s5" ? sampleDatabase(client, sampling.signal) : undefined,
        ]);
        databaseSamples = samples;
        exit = code;
      } finally {
        await rm(privateDir, { recursive: true, force: true });
      }
      signal.throwIfAborted();
      // k6 の出力が途中で切れた回も、DB から取得できた実数を残す。
      await writeFile(
        join(output, "after-k6.json"),
        JSON.stringify(await inspectSales(db, trial.performanceId), null, 2),
      );
      const metrics = await readMetrics(points);
      if (scenario === "s7" && exit === 0) {
        const before = await inspectSales(db, trial.performanceId);
        if (!before.openOrders) throw new Error("DB の一時停止時に確定待ちの注文がありません");
        await interruptDatabase();
      }
      const result = await verifyRun(
        db,
        scenario,
        origin,
        trial.performanceId,
        trial.seatIds.length,
        members.map((m) => m.member.id),
        metrics,
        signal,
      );
      const summary = {
        scenario,
        profile,
        version,
        rate,
        seconds,
        hotSeats,
        k6Exit: exit,
        databaseSamples,
        counts: metrics.counts,
        latencyMs: metrics.latency,
        statuses: metrics.statuses,
        ...result,
        ok: result.ok && exit === 0,
      };
      const json = JSON.stringify(summary, null, 2);
      await writeFile(join(output, "result.json"), json + "\n");
      console.log(json);
      if (!summary.ok) process.exitCode = 1;
    });
  } finally {
    await server.close();
  }
});
