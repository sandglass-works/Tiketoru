import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect } from "vitest";
import { z } from "zod";
import { Station } from "../../scripts/gate/station.ts";
import { settle } from "../../src/db/confirm.ts";
import { issueCode, exchangeCode, tokenHash } from "../../src/db/member-auth.ts";
import { gateScans, tickets } from "../../src/db/schema/sales.ts";
import { payments } from "../../src/db/schema/settlement.ts";
import { now } from "../../src/lib/time.ts";
import app from "../../src/worker/index.ts";
import { SESSION_COOKIE } from "../../src/worker/member.ts";
import { dbTest } from "./fixture.ts";
import { sale } from "./sale.ts";
import { qrKeyPair } from "../lib/ticket-keys.ts";

dbTest("確定済みチケットを端末で読み、再起動後の並行同期・再送と返金済みの照合を行う", async ({ db: client }) => {
  const db = drizzle(client);
  const { userId, orderId, performanceId, newItem } = await sale(client);
  await newItem();
  const paymentId = crypto.randomUUID();
  await db.insert(payments).values({
    id: paymentId,
    orderId,
    provider: "mock",
    idempotencyKey: paymentId,
    amountYen: 1000,
    status: "succeeded",
  });
  expect((await settle(db, paymentId, true)).status).toBe("confirmed");

  const key = await qrKeyPair();
  function device() {
    const deviceId = crypto.randomUUID(),
      token = randomBytes(32).toString("base64url");
    return { deviceId, performanceId, hash: tokenHash(token), auth: "Bearer " + deviceId + "." + token };
  }
  const north = device(),
    south = device(),
    otherDate = { ...device(), performanceId: crypto.randomUUID() };
  // 各 HTTP 要求は独立接続を使い、アプリと同じ権限で同じテスト DB に接続する。
  const url = new URL("postgresql://localhost");
  url.port = String(client.port);
  url.username = "tiketoru_app";
  url.pathname = client.database ?? "";
  const bindings = {
    HYPERDRIVE: { connectionString: url.href },
    MAIL_MODE: "log",
    TURNSTILE_ACTION: "",
    TURNSTILE_HOSTNAME: "",
    MEMBER_LIMIT: { limit: async () => ({ success: true }) },
    TICKET_KEYS: JSON.stringify([key.private]),
    GATE_DEVICES: JSON.stringify(
      [north, south, otherDate].map(({ deviceId, performanceId, hash }) => ({ deviceId, performanceId, hash })),
    ),
  };
  const origin = "https://example.com";
  const get = (path: string, cookie = "") =>
    app.request(origin + "/api" + path, { headers: { Cookie: cookie } }, bindings);
  const sync = async (auth: string, scans: unknown[], cookie = "") =>
    app.request(
      origin + "/api/gate/scans",
      {
        method: "POST",
        headers: { Origin: origin, Authorization: auth, Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ scans }),
      },
      bindings,
    );
  async function login(id: string) {
    const email = id + "@example.com",
      secret = crypto.randomUUID();
    const code = await issueCode(db, email, secret);
    if (!code) throw new Error("確認コードが必要です");
    const session = await exchangeCode(db, email, code, secret);
    if (!session) throw new Error("会員セッションが必要です");
    return SESSION_COOKIE + "=" + session.token;
  }
  const member = await login(userId),
    other = await login(crypto.randomUUID());
  expect((await get("/me/tickets")).status).toBe(401);
  expect(await (await get("/me/tickets", other)).json()).toEqual({ tickets: [] });
  const list = await get("/me/tickets", member);
  expect(list.headers.get("Cache-Control")).toBe("private, no-store");
  const {
    tickets: [ticket],
  } = z
    .object({ tickets: z.tuple([z.object({ ticketId: z.uuid(), status: z.literal("valid") })]) })
    .parse(await list.json());
  const path = "/tickets/" + ticket.ticketId;
  expect((await get(path, other)).status).toBe(404);
  const { qr } = z.object({ qr: z.string() }).parse(await (await get(path, member)).json());
  const dir = mkdtempSync(join(tmpdir(), "ticket-gate-"));
  const reopen = () => new Station(join(dir, "station.sqlite"), north.deviceId, performanceId, origin);
  let station = reopen();
  try {
    station.setKeys(await (await get("/gate/keys")).json());
    const scanId = await station.read(qr);
    station.close();
    station = reopen();
    await expect(station.read(qr)).rejects.toThrow("読取済み");
    const scans = station.pending();
    const [scan] = scans;
    if (!scan) throw new Error("未送信の読取が必要です");
    expect((await sync("", scans, member)).status).toBe(401);
    expect((await sync(device().auth, scans)).status).toBe(401);
    expect((await sync(south.auth.replace(south.deviceId, north.deviceId), scans)).status).toBe(401);
    expect(await (await sync(otherDate.auth, scans)).json()).toMatchObject({ results: [{ result: "invalid" }] });
    const [first, second, simultaneousRetry] = await Promise.all([
      sync(north.auth, scans),
      sync(south.auth, scans),
      sync(north.auth, scans),
    ]);
    const firstBody: unknown = await first.json();
    expect(await simultaneousRetry.json()).toEqual(firstBody);
    const { result } = z
      .object({ results: z.tuple([z.object({ result: z.enum(["accepted", "duplicate"]) })]) })
      .parse(firstBody).results[0];
    expect(await second.json()).toEqual({
      results: [{ scanId, result: result === "accepted" ? "duplicate" : "accepted" }],
    });
    expect(station.pending()).toEqual(scans); // 初回の応答を端末に届けず、同じ読取を再送する。
    const retried: unknown = await (await sync(north.auth, scans)).json();
    expect(retried).toEqual(firstBody);
    expect(() => station.acknowledge(scans, { results: [] })).toThrow();
    station.acknowledge(scans, retried);
    expect(station.pending()).toEqual([]);
    await expect(station.read(qr)).rejects.toThrow("読取済み");
    expect(await (await get(path, member)).json()).toMatchObject({ status: "used", qr: null });
    expect(await (await sync(north.auth, [{ ...scan, qr: qr + "X" }])).json()).toMatchObject({
      results: [{ result: "conflict" }],
    });
    expect(await db.select().from(gateScans).where(eq(gateScans.ticketId, ticket.ticketId))).toHaveLength(2);

    await db.update(tickets).set({ status: "void" }).where(eq(tickets.id, ticket.ticketId));
    const another = { qr, scannedAt: now().toISOString(), scanId: crypto.randomUUID() };
    const invalid = { ...another, scanId: crypto.randomUUID(), qr: "invalid" };
    expect(await (await sync(north.auth, [another, invalid, scan])).json()).toEqual({
      results: [
        { scanId: another.scanId, result: "void" },
        { scanId: invalid.scanId, result: "invalid" },
        { scanId, result },
      ],
    });
    expect(await (await sync(north.auth, scans)).json()).toEqual(firstBody);
    expect(await (await get(path, member)).json()).toMatchObject({ status: "void", qr: null });
  } finally {
    station.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
