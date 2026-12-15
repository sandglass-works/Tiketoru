import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tokenHash } from "../../src/db/member-auth.ts";

export function setupOps() {
  const token = randomBytes(32).toString("base64url");
  const staffId = randomUUID();
  const grants = ["pauseSales", "resumeSales", "readInventory", "restoreInventory", "runOperations"];
  mkdirSync("scratch", { recursive: true });
  mkdirSync("scratch/ops", { mode: 0o700 });
  writeFileSync("scratch/ops/token", token, { flag: "wx", mode: 0o600 });
  writeFileSync(
    "scratch/ops/worker.env",
    [
      "STAFF_LOCAL_AUTH='" + JSON.stringify({ staffId, hash: tokenHash(token) }) + "'",
      "STAFF_GRANTS='" + JSON.stringify({ [staffId]: grants }) + "'",
      "TICKET_KEYS='[]'",
      "GATE_DEVICES='[]'",
      "TIKETORU_OPS=1",
      "",
    ].join("\n"),
    { flag: "wx", mode: 0o600 },
  );
}
