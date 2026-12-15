import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tokenHash } from "../../src/db/member-auth.ts";
import { z } from "zod";

export function trialTicketKeys() {
  const privateKey = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  return JSON.stringify([{ ...privateKey, kid: crypto.randomUUID() }]);
}

/** ローカルの Worker と入場口にそれぞれ必要な資格情報だけを用意する。 */
export function setupStation(directory: string, performance: string | undefined) {
  const performanceId = z.uuid().toLowerCase().parse(performance);
  const deviceId = crypto.randomUUID();
  const token = randomBytes(32).toString("base64url");
  const hash = tokenHash(token);
  // 上書きすると、発行済み QR と端末の未送信記録を引き継げない。
  mkdirSync(directory, { mode: 0o700 });
  const save = (name: string, content: string) =>
    writeFileSync(join(directory, name), content, { mode: 0o600, flag: "wx" });
  try {
    save(
      "worker.env",
      `TICKET_KEYS='${trialTicketKeys()}'\nGATE_DEVICES='${JSON.stringify([{ deviceId, performanceId, hash }])}'\n`,
    );
    save("device.env", `GATE_DEVICE_ID=${deviceId}\nGATE_PERFORMANCE_ID=${performanceId}\nGATE_TOKEN=${token}\n`);
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
