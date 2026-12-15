import { exports } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { ShopperSession } from "./shopper-session.ts";
import type { Selection } from "../domain/shopping.ts";
import { inventoryName } from "../domain/inventory.ts";
import { now } from "../lib/time.ts";

async function fixture() {
  const performance = crypto.randomUUID(),
    member = crypto.randomUUID(),
    type = crypto.randomUUID();
  const shopper = exports.ShopperSession.getByName(JSON.stringify([performance, member]));
  const token = { member, performance, shard: 0, jti: crypto.randomUUID(), expiresAt: now().getTime() + 60000 };
  const shard = exports.QueueShard.getByName(JSON.stringify([performance, 0]));
  await runInDurableObject(shard, (_, ctx) => {
    ctx.storage.kv.put("snapshot", { at: now().getTime(), state: "waiting" });
    ctx.storage.sql.exec(
      "INSERT INTO entries(member,ticket,score,bucket,joined,phase,until,jti) VALUES(?,?,0,0,0,'admitted',?,?)",
      member,
      crypto.randomUUID(),
      token.expiresAt,
      token.jti,
    );
  });
  const start = () => shopper.start(crypto.randomUUID(), token, false);
  const selection: Selection = {
    kind: "general",
    performanceId: performance,
    ticketTypeId: type,
    quantity: 2,
    quota: 20,
    priceYen: 500,
  };
  const count = { quantity: 1, confirmedIds: [], limit: 4 };
  const hold = (key: string) => shopper.hold(key, performance, member, selection, [], count);
  return {
    shopper,
    shard,
    token,
    performance,
    member,
    start,
    hold,
    selection,
    count,
    pool: exports.StockPool.getByName(inventoryName(performance, type, 0)),
  };
}

it("入場は1回だけ消費し、同じ要求の再送・一時停止・無操作期限を判定する", async () => {
  const { shopper, token } = await fixture();
  const key = crypto.randomUUID();
  expect(await shopper.visit()).toBe(false);
  expect(await shopper.start(key, token, true)).toEqual({ code: "sale_paused" });
  expect(await shopper.start(key, { ...token, expiresAt: now().getTime() }, false)).toEqual({ code: "not_admitted" });
  const first = await shopper.start(key, token, false);
  expect(first.code).toBe("started");
  expect(await shopper.start(key, token, false)).toEqual(first);
  expect(await shopper.start(crypto.randomUUID(), token, false)).toEqual({ code: "not_admitted" });
  expect(await shopper.visit()).toBe(true);
  await runInDurableObject(shopper, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE visits SET idleUntil=0");
  });
  expect(await shopper.visit()).toBe(false);
});

it("同じ会員の別キーの並行要求は確定済み分を含む上限を守り、同じキーは再起動後も同じ応答になる", async () => {
  const { shopper, start, hold, pool } = await fixture();
  await start();
  const keys = Array.from({ length: 6 }, () => crypto.randomUUID());
  const results = await Promise.all(keys.map(hold));
  expect(results.filter((r) => r.code === "limit_exceeded")).toHaveLength(5);
  const index = results.findIndex((r) => r.code === "held");
  const key = keys[index],
    saved = results[index];
  if (!key || saved?.code !== "held") throw new Error("成功した仮押さえが必要です");
  await evictDurableObject(shopper);
  expect(await hold(key)).toEqual(saved);
  expect((await pool.counts()).held).toBe(2);
  expect(await shopper.release(saved.holdId)).toBe(true);
  expect(await shopper.release(saved.holdId)).toBe(true);
  expect((await pool.counts()).held).toBe(0);
  expect((await hold(crypto.randomUUID())).code).toBe("held");
});

it("仮押さえと発券の再送は計測を増やさず、参加からの時間は確定時刻で測る", async () => {
  const { shopper, token, performance, member, selection, count } = await fixture();
  const joined = now().getTime() - 120_000;
  await shopper.start(crypto.randomUUID(), { ...token, joined }, false);
  await runInDurableObject(shopper, async (_, ctx) => {
    const writeDataPoint = vi.fn();
    const session = new ShopperSession(ctx, { BUSINESS_METRICS: { writeDataPoint } });
    const hold = () => session.hold("key", performance, member, selection, [], count);
    const held = await hold();
    if (held.code !== "held") throw new Error("仮押さえが必要です");
    expect(await hold()).toEqual(held);
    await session.checkout(held.holdId);
    await session.commit(held.holdId);
    await session.finishOrder(held.holdId);
    for (let i = 0; i < 2; i++) await session.ticketsIssued(held.holdId, "notification", joined + 45_000);
    expect(writeDataPoint.mock.calls).toEqual([
      [{ indexes: ["held"], blobs: ["held"], doubles: [1] }],
      [{ indexes: ["join_to_confirm_ms"], blobs: ["join_to_confirm_ms"], doubles: [45_000] }],
    ]);
  });
});

it("在庫の成功後に応答を失っても枚数を確保し続け、再送は同じ在庫を引き継ぐ", async () => {
  const { shopper, start, hold, pool, performance, member } = await fixture();
  await start();
  const first = await hold("first");
  if (first.code !== "held") throw new Error("在庫の成功が必要です");
  await runInDurableObject(shopper, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE reservations SET outcome=NULL,part=NULL");
  });
  await evictDurableObject(shopper);
  expect((await hold("second")).code).toBe("limit_exceeded");
  expect(await hold("first")).toEqual(first);
  expect((await pool.counts()).held).toBe(2);
  expect(
    await exports.ShopperSession.getByName(JSON.stringify([performance, member + "2"])).release(first.holdId),
  ).toBe(false);
});

it("指定席の区画をまたぐ競合では途中まで取れた席を戻し、最新の空席を返す", async () => {
  const { shopper, start, performance, member } = await fixture();
  await start();
  const a = { name: inventoryName(performance, "A", 0), seatIds: ["a"] };
  const b = { name: inventoryName(performance, "B", 0), seatIds: ["b", "c"] };
  const other = exports.SeatSection.getByName(b.name);
  await other.initialize(b.seatIds);
  await other.hold({ holdId: "other", memberId: "other", expiresAt: now().getTime() + 60000 }, ["b"]);
  const target: Selection = {
    kind: "reserved",
    blocks: [a, { ...b, seatIds: ["b"] }],
    items: ["a", "b"].map((seatId) => ({ seatId, ticketTypeId: "type", priceYen: 500 })),
  };
  const result = await shopper.hold("request", performance, member, target, [a, b], {
    quantity: 0,
    limit: 4,
    confirmedIds: [],
  });
  expect(result).toEqual({ code: "seat_taken", unavailableSeats: ["b"], availableSeats: ["a", "c"] });
  expect(await exports.SeatSection.getByName(a.name).available()).toEqual(["a"]);
});

it("期限ちょうどの仮押さえを本人の上限から外し、同じ枚数を取り直せる", async () => {
  const { shopper, start, hold, pool } = await fixture();
  await start();
  const first = await hold("old");
  expect(first.code).toBe("held");
  const time = now().getTime();
  await runInDurableObject(shopper, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE reservations SET expiresAt=?", time);
  });
  await runInDurableObject(pool, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE holds SET expiresAt=?", time);
  });
  expect((await hold("new")).code).toBe("held");
  expect((await pool.counts()).held).toBe(2);
  expect(await hold("old")).toEqual(first);
});

it("購入開始と訪問で同じ枠の無操作期限を更新し、期限を過ぎた枠は次の訪問で取り戻せない", async () => {
  const { shopper, token, start } = await fixture();
  await start();
  const shard = exports.QueueShard.getByName(JSON.stringify([token.performance, token.shard]));
  const expiry = () =>
    runInDurableObject(
      shard,
      (_, ctx) =>
        ctx.storage.sql.exec<{ until: number }>("SELECT until FROM entries WHERE jti=?", token.jti).one().until,
    );
  const initial = await expiry();
  expect((await shard.report()).occupied).toBe(1);
  expect(await shopper.visit()).toBe(true);
  expect(await expiry()).toBeGreaterThanOrEqual(initial);
  await runInDurableObject(shard, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE entries SET until=0 WHERE jti=?", token.jti);
  });
  expect((await shard.report()).occupied).toBe(0);
  expect(await shopper.visit()).toBe(false);
  expect((await shard.report()).occupied).toBe(0);
});

it("区画で消費して購入記録を保存する前に中断しても、同じキーから最初の開始結果を復元する", async () => {
  const { shopper, token } = await fixture();
  const key = crypto.randomUUID();
  const shard = exports.QueueShard.getByName(JSON.stringify([token.performance, token.shard]));
  await runInDurableObject(shopper, (_, ctx) => {
    ctx.storage.kv.put("start:" + key, token);
  });
  const until = now().getTime() + 60000;
  expect(await shard.consume(token.member, token.jti, key, until)).toEqual({ code: "started", until });
  await evictDurableObject(shopper);
  expect(await shopper.started(key)).toBe(new Date(until).toISOString());
  expect(await shopper.visit()).toBe(true);
  expect((await shard.report()).occupied).toBe(1);
});

it("同一の期限まで延長し、決済中の解放を防ぎ、在庫確定直後の再起動から成功を再取得できる", async () => {
  const { shopper, start, hold, pool } = await fixture();
  await start();
  const held = await hold("order");
  if (held.code !== "held") throw new Error("仮押さえが必要です");
  const first = await shopper.checkout(held.holdId);
  expect(Date.parse(first?.expiresAt ?? "") - Date.parse(held.expiresAt)).toBe(600000);
  expect(await shopper.checkout(held.holdId)).toEqual(first);
  expect(await shopper.release(held.holdId)).toBe(false);
  expect(await shopper.commit(held.holdId)).toBe(true);
  await evictDurableObject(shopper);
  expect(await shopper.commit(held.holdId)).toBe(true);
  expect((await pool.counts()).sold).toBe(2);
  expect((await hold("another")).code).toBe("limit_exceeded");
});

it("複数区画の一部が期限切れなら再配送でも確定を失敗にし、確定済みの区画を追跡できる", async () => {
  const room = await fixture();
  const { shopper } = room;
  const { held, stub } = await holdTwoSections(room);

  await runInDurableObject(stub("b"), (_, ctx) => {
    ctx.storage.sql.exec("UPDATE holds SET expiresAt=0 WHERE holdId=?", held.holdId);
  });
  for (let i = 0; i < 2; i++) expect(await shopper.commit(held.holdId)).toBe(false);
  await shopper.closeOrder(held.holdId);
  expect(await stub("a").sold()).toMatchObject([{ holdId: held.holdId, seatId: "a" }]);
  expect(await stub("b").available()).toEqual(["b"]);
});

it("再入場後に前の注文が決着しても新しい購入枠を保ち、今回の注文だけが返却できる", async () => {
  const { shopper, shard, token, start, hold } = await fixture();
  await start();
  const old = await hold("old");
  if (old.code !== "held") throw new Error("以前の購入の仮押さえが必要です");
  await shopper.checkout(old.holdId);
  // 以前の購入の無操作期限を過ぎ、区画が同じ会員に次の入場を許した状態。
  const next = { ...token, jti: crypto.randomUUID() };
  await runInDurableObject(shard, (_, ctx) => {
    ctx.storage.sql.exec(
      "UPDATE entries SET phase='admitted',jti=?,until=? WHERE member=?",
      next.jti,
      next.expiresAt,
      next.member,
    );
  });
  expect((await shopper.start("next", next, false)).code).toBe("started");
  await evictDurableObject(shopper);
  await shopper.closeOrder(old.holdId);
  const current = await hold("current");
  if (current.code !== "held") throw new Error("再入場後の仮押さえが必要です");
  await shopper.finishOrder(old.holdId);
  expect((await shard.report()).occupied).toBe(1);
  await shopper.finishOrder(current.holdId);
  await shopper.finishOrder(current.holdId);
  expect((await shard.report()).occupied).toBe(0);
  expect(await shopper.visit()).toBe(false);
});

async function holdTwoSections({ shopper, performance, member, start }: Awaited<ReturnType<typeof fixture>>) {
  const blocks = ["a", "b"].map((id) => ({ name: inventoryName(performance, id, 0), seatIds: [id] }));
  const target: Selection = {
    kind: "reserved",
    blocks,
    items: ["a", "b"].map((seatId) => ({ seatId, ticketTypeId: "type", priceYen: 1000 })),
  };
  await start();
  const held = await shopper.hold("order", performance, member, target, blocks, {
    quantity: 0,
    confirmedIds: [],
    limit: 2,
  });
  if (held.code !== "held") throw new Error("仮押さえが必要です");
  await shopper.checkout(held.holdId);
  const stub = (id: string) => exports.SeatSection.getByName(inventoryName(performance, id, 0));
  return { held, stub };
}

it("返金の解放が区画の途中で切れても再配送で揃い、再販売した席を取り消さない", async () => {
  const room = await fixture();
  const { shopper } = room;
  const { held, stub } = await holdTwoSections(room);
  expect(await shopper.commit(held.holdId)).toBe(true);
  expect(await stub("a").void(held.holdId)).toBe(true);
  await evictDurableObject(shopper);
  await shopper.voidInventory(held.holdId);
  expect(await stub("b").available()).toEqual(["b"]);
  const next = { holdId: "next", memberId: "another", expiresAt: now().getTime() + 60000 };
  expect(await stub("a").hold(next, ["a"])).toBe("held");
  await shopper.voidInventory(held.holdId);
  expect(await stub("a").available()).toEqual([]);
});
