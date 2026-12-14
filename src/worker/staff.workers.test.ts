import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, expect, it, vi, inject } from "vitest";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { env } from "cloudflare:workers";
import { staffCaller } from "../../tests/workers/staff.ts";
import { withDatabase } from "../db/connection.ts";
import { auditLogs } from "../db/schema/settlement.ts";
import { readPerformance } from "../db/catalog.ts";
import { now } from "../lib/time.ts";
import type {} from "../../tests/db/worker-context.ts";

afterEach(() => vi.restoreAllMocks());

it("Access の本人・署名・対象アプリと操作権限を確かめ、開発用の資格情報を受け付けない", async () => {
  const staff = staffCaller(["registerPerformance"]);
  const issuer = "https://" + crypto.randomUUID() + ".cloudflareaccess.com",
    audience = crypto.randomUUID();
  const config = {
    ...staff.bindings,
    STAFF_AUTH_MODE: "access",
    STAFF_ACCESS_ISSUER: issuer,
    STAFF_ACCESS_AUDIENCE: audience,
  };
  const post = (token?: string, path = "/events") =>
    staff.post(path, {}, crypto.randomUUID(), config, token ? { "Cf-Access-Jwt-Assertion": token } : {});
  const keys = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: "test" };
  const fetchKeys = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ keys: [jwk] }));
  function sign(claims = {}, key = keys.privateKey) {
    return new SignJWT({
      type: "app",
      sub: staff.staffId,
      aud: audience,
      iss: issuer,
      exp: Math.floor(now().getTime() / 1000) + 300,
      ...claims,
    })
      .setProtectedHeader({ alg: "RS256", kid: "test" })
      .sign(key);
  }
  expect((await post()).status).toBe(401);
  const valid = await sign();
  expect((await post(valid)).status).toBe(400);
  expect((await post(valid, "/orders/" + crypto.randomUUID() + "/refund")).status).toBe(403);
  for (const invalid of [
    { iss: "https://example.com" },
    { aud: "elsewhere" },
    { exp: 0 },
    { type: "org" },
    { sub: "" },
  ]) {
    expect((await post(await sign(invalid))).status).toBe(401);
  }
  expect((await post(await sign({}, (await generateKeyPair("RS256")).privateKey))).status).toBe(401);
  expect((await post(await sign({ sub: crypto.randomUUID() }))).status).toBe(403);
  expect(fetchKeys.mock.calls.map(([url]) => String(url))).toEqual([issuer + "/cdn-cgi/access/certs"]);
});

it.skipIf(!inject("workerDatabaseUrl"))("同時登録・再送は同じ結果となり、公演と日程の監査を各1件だけ残す", async () => {
  const staff = staffCaller(),
    key = crypto.randomUUID();
  const create = (name: string) => staff.post("/events", { name }, key);
  const [a, b] = await Promise.all([create("登録の確認"), create("登録の確認")]);
  expect([a.status, b.status]).toEqual([201, 201]);
  expect(a.headers.get("cache-control")).toBe("private, no-store");
  const receipt = z.object({ eventId: z.uuid() }).parse(await a.json());
  expect(await b.json()).toEqual(receipt);
  expect((await create("別の公演")).status).toBe(422);
  const path = "/events/" + receipt.eventId + "/performances";
  const starts = now().getTime();
  const data = {
    venue: "試験会場",
    startsAt: new Date(starts + 7200000),
    saleStartsAt: new Date(starts),
    saleEndsAt: new Date(starts + 3600000),
    perAccountLimit: 4,
    admissionPerSecond: 5,
    maxActiveShoppers: 10,
    ticketTypes: [
      { kind: "reserved", priceYen: 1000, capacity: 2 },
      { kind: "reserved", priceYen: 2000, capacity: 3 },
      { kind: "general", priceYen: 500, capacity: 4 },
    ],
  };
  expect((await staff.post(path, { ...data, saleEndsAt: data.saleStartsAt })).status).toBe(400);
  const response = await staff.post(path, data);
  expect(response.status).toBe(201);
  const { performanceId } = z.object({ performanceId: z.uuid() }).parse(await response.json());
  if (!env.HYPERDRIVE) throw new Error("テスト用 DB が必要です");
  await withDatabase(env.HYPERDRIVE.connectionString, async (db) => {
    expect((await readPerformance(db, performanceId))?.ticketTypes).toHaveLength(3);
    expect(
      (await db.select().from(auditLogs).where(eq(auditLogs.actorId, staff.staffId)))
        .map((r) => [r.action, r.targetId])
        .sort(),
    ).toEqual([
      ["registerEvent", receipt.eventId],
      ["registerPerformance", performanceId],
    ]);
  });
});
