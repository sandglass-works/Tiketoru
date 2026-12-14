import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  batchLimit,
  publicKeys,
  receipt,
  scanInput,
  verifyTicket,
  type Scan,
  type PublicKeys,
} from "../../src/domain/ticket-qr.ts";
import { now } from "../../src/lib/time.ts";

/** 端末ごとの SQLite。公開鍵・読取・集約結果を再起動後も引き継ぐ。 */
export class Station {
  private readonly db: DatabaseSync;
  private readonly performanceId: string;

  constructor(path: string, deviceId: string, performanceId: string, origin: string) {
    this.db = new DatabaseSync(path);
    this.performanceId = performanceId;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS station (id INTEGER PRIMARY KEY CHECK (id=1), device TEXT, performance TEXT, origin TEXT, jwks TEXT);
      CREATE TABLE IF NOT EXISTS scans (scanId TEXT PRIMARY KEY, ticketId TEXT UNIQUE NOT NULL, scannedAt TEXT NOT NULL, qr TEXT, result TEXT);
    `);
    this.db
      .prepare("INSERT INTO station (id,device,performance,origin) VALUES (1,?,?,?) ON CONFLICT DO NOTHING")
      .run(deviceId, performanceId, origin);
    if (
      !this.db
        .prepare("SELECT id FROM station WHERE device=? AND performance=? AND origin=?")
        .get(deviceId, performanceId, origin)
    ) {
      this.close();
      throw new Error("保存先に登録した端末・日程・接続先が異なります");
    }
  }

  close() {
    this.db.close();
  }

  setKeys(value: unknown) {
    const keys = publicKeys.parse(value);
    this.db.prepare("UPDATE station SET jwks=? WHERE id=1").run(JSON.stringify(keys));
  }

  private keys(): PublicKeys {
    const row = this.db.prepare("SELECT jwks FROM station WHERE id=1").get();
    if (typeof row?.["jwks"] !== "string") throw new Error("オンラインで公開鍵を取得してください");
    return publicKeys.parse(JSON.parse(row["jwks"]));
  }

  async read(qr: string) {
    const ticketId = await verifyTicket(this.keys(), qr, this.performanceId);
    if (!ticketId) throw new Error("署名か担当日程が一致しません");
    const scan = scanInput.parse({ scanId: crypto.randomUUID(), scannedAt: now().toISOString(), qr });
    const inserted = this.db
      .prepare("INSERT INTO scans (scanId,ticketId,scannedAt,qr) VALUES (?,?,?,?) ON CONFLICT(ticketId) DO NOTHING")
      .run(scan.scanId, ticketId, scan.scannedAt, qr);
    if (!inserted.changes) throw new Error("この端末で読取済みです");
    return scan.scanId;
  }

  pending(): Scan[] {
    return this.db
      .prepare("SELECT scanId, scannedAt, qr FROM scans WHERE result IS NULL ORDER BY rowid LIMIT ?")
      .all(batchLimit)
      .map((row) => scanInput.parse(row));
  }

  acknowledge(scans: Scan[], response: unknown) {
    const { results } = z.object({ results: z.array(receipt) }).parse(response);
    if (results.length !== scans.length || results.some((item, i) => item.scanId !== scans[i]?.scanId))
      throw new Error("未送信の読取と応答が一致しません");
    const update = this.db.prepare("UPDATE scans SET result=?, qr=NULL WHERE scanId=? AND result IS NULL");
    this.db.exec("BEGIN");
    try {
      for (const item of results) update.run(item.result, item.scanId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return results;
  }
}
