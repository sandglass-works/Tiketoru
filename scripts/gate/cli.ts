import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { cliArgs } from "../lib/args.ts";

const args = cliArgs({
  options: { performance: { type: "string" }, origin: { type: "string" } },
  allowPositionals: true,
  usage: "pnpm gate:device setup --performance <日程UUID> / keys / read / sync",
});
const [command] = args.positionals;
if (args.positionals.length !== 1 || !command || !["setup", "keys", "read", "sync"].includes(command))
  throw new Error("操作は setup / keys / read / sync のいずれかです");
const directory = "scratch/gate";
if (command === "setup") {
  const { setupStation } = await import("./setup.ts");
  mkdirSync("scratch", { recursive: true });
  setupStation(directory, args.values.performance);
  console.log("端末用と Worker 用の設定を scratch/gate に作成しました");
} else {
  const deviceId = z.uuid().parse(process.env["GATE_DEVICE_ID"]);
  const performanceId = z.uuid().parse(process.env["GATE_PERFORMANCE_ID"]);
  const url = new URL(args.values.origin ?? "http://localhost:" + readFileSync(".dev-port", "utf8").trim());
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  )
    throw new Error("端末の接続先には HTTPS または手元のループバックアドレスが必要です");
  const { Station } = await import("./station.ts");
  const station = new Station(join(directory, "station.sqlite"), deviceId, performanceId, url.origin);
  try {
    if (command === "read") {
      console.log("読取を受け付けました", await station.read(readFileSync(0, "utf8").trim()));
    } else if (command === "keys") {
      const res = await fetch(new URL("/api/gate/keys", url), { redirect: "error" });
      if (!res.ok) throw new Error(`公開鍵を取得できません（HTTP ${res.status}）`);
      station.setKeys(await res.json());
      console.log("公開鍵を保存しました");
    } else {
      const token = z
        .string()
        .regex(/^[A-Za-z0-9_-]{43}$/)
        .parse(process.env["GATE_TOKEN"]);
      let pending = station.pending();
      while (pending.length) {
        const res = await fetch(new URL("/api/gate/scans", url), {
          method: "POST",
          redirect: "error",
          headers: {
            Origin: url.origin,
            "Content-Type": "application/json",
            Authorization: `Bearer ${deviceId}.${token}`,
          },
          body: JSON.stringify({ scans: pending }),
        });
        if (!res.ok) throw new Error(`入場記録を送信できません（HTTP ${res.status}）`);
        for (const item of station.acknowledge(pending, await res.json())) console.log(item.scanId, item.result);
        pending = station.pending();
      }
    }
  } finally {
    station.close();
  }
}
