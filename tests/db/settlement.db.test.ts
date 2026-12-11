import { expect } from "vitest";
import { dbTest } from "./fixture.ts";
import { sale } from "./sale.ts";

dbTest("決済の冪等キーと決済サービス側の ID はそれぞれ一意", async ({ db }) => {
  const { orderId } = await sale(db);
  const pay = (key: string, providerId: string | null) =>
    db.query(
      `INSERT INTO payments
    (order_id,provider,provider_payment_id,idempotency_key,status,amount_yen) VALUES ($1,'mock',$2,$3,'created',1000)`,
      [orderId, providerId, key],
    );
  await pay("payment-1", "receipt-1");
  await expect(pay("payment-1", "receipt-2")).rejects.toMatchObject({
    code: "23505",
    constraint: "payments_idempotency_key_unique",
  });
  await expect(pay("payment-2", "receipt-1")).rejects.toMatchObject({
    code: "23505",
    constraint: "payments_provider_payment_id_unique",
  });
  expect((await pay("payment-2", null)).rowCount).toBe(1);
});

dbTest("通知の ID は決済サービスごとに一度だけ記録する", async ({ db }) => {
  const notify = (provider: string) =>
    db.query("INSERT INTO payment_events (provider,provider_event_id,payload) VALUES ($1,'event-1','{}')", [provider]);
  await notify("mock");
  await expect(notify("mock")).rejects.toMatchObject({ code: "23505", constraint: "provider_event" });
  expect((await notify("stripe")).rowCount).toBe(1);
});

dbTest("API の冪等キーは会員ごとに要求ハッシュと応答を保持する", async ({ db }) => {
  const a = await sale(db),
    b = await sale(db);
  const record = (userId: string, hash: string) =>
    db.query(
      `INSERT INTO idempotency_keys
    (user_id,key,request_hash,response_status,response_body) VALUES ($1,'request-1',$2,201,'{"ok":true}')`,
      [userId, hash],
    );
  await record(a.userId, "first");
  for (const hash of ["first", "different"]) {
    await expect(record(a.userId, hash)).rejects.toMatchObject({
      code: "23505",
      constraint: "idempotency_keys_user_id_key_pk",
    });
  }
  const saved = await db.query(
    "SELECT request_hash,response_status,response_body FROM idempotency_keys WHERE user_id=$1 AND key='request-1'",
    [a.userId],
  );
  expect(saved.rows).toEqual([{ request_hash: "first", response_status: 201, response_body: { ok: true } }]);
  expect((await record(b.userId, "different")).rowCount).toBe(1);
});

dbTest("アプリのロールで監査ログに追記して読める。更新・削除・全消去は権限エラー", async ({ db }) => {
  await db.query("SET ROLE tiketoru_app");
  try {
    await db.query("INSERT INTO audit_logs (actor_id,action,target_id) VALUES ('staff-1','pause','performance-1')");
    for (const change of ["UPDATE audit_logs SET action='resume'", "DELETE FROM audit_logs", "TRUNCATE audit_logs"]) {
      await expect(db.query(change)).rejects.toMatchObject({ code: "42501" });
    }
    expect((await db.query("SELECT action FROM audit_logs")).rows).toEqual([{ action: "pause" }]);
  } finally {
    await db.query("RESET ROLE");
  }
});
