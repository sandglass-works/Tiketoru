import { inventoryName } from "../domain/inventory.ts";
import { exports } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { type QueueSettings, type Snapshot, shardName } from "../domain/queue.ts";
import { QueueShard } from "./queue-shard.ts";
import { now } from "../lib/time.ts";

async function room(maximum: number) {
  const time = now().getTime();
  const performance = crypto.randomUUID(),
    type = crypto.randomUUID();
  const config: QueueSettings = {
    performance,
    starts: time - 2000,
    ends: time + 3600000,
    rate: 1,
    maximum,
    status: "on_sale",
  };
  const coordinator = exports.QueueCoordinator.getByName(performance);
  await runInDurableObject(coordinator, (_, ctx) => {
    ctx.storage.kv.put("layout", { groups: [], types: [{ ticketTypeId: type, quota: 2 }] });
  });
  const shard = exports.QueueShard.getByName(shardName(performance, 0));
  const tick = () => runInDurableObject(coordinator, (instance) => instance.alarm());
  return { shard, coordinator, config, tick, type };
}
it("配布中の再起動でも同じ回の割当を二重に消費せず、未使用トークンの期限で次の人に枠が戻る", async () => {
  const { shard, coordinator, config, tick } = await room(1);
  const first = await shard.join(config, "first", crypto.randomUUID());
  expect(await shard.join(config, "first", crypto.randomUUID())).toEqual(first);
  const second = await shard.join(config, "second", crypto.randomUUID());
  // 同じ score に集中した境界での同点を再現する。
  await runInDurableObject(shard, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE entries SET score=1,bucket=1024");
  });
  const [winner, waiting] = [
    { ...first, member: "first" },
    { ...second, member: "second" },
  ].sort((a, b) => a.ticket.localeCompare(b.ticket));
  if (!winner || !waiting) throw new Error("2人の整理券が必要です");
  await tick();
  const issued = await shard.admit(winner.member, winner.ticket, "first-key");
  expect(issued.state).toBe("admitted");
  expect((await shard.admit(waiting.member, waiting.ticket, "next-key")).state).toBe("waiting");
  await runInDurableObject(coordinator, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE round SET delivered=0");
  });
  await evictDurableObject(coordinator);
  await tick();
  expect(await shard.admit(winner.member, winner.ticket, "rotated-key")).toEqual(issued);
  expect((await shard.report()).occupied).toBe(1);
  await runInDurableObject(shard, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE entries SET until=0 WHERE member=?", winner.member);
  });
  expect((await shard.admit(winner.member, winner.ticket, "rotated-key")).state).toBe("expired");
  await expect
    .poll(
      async () => {
        await tick();
        return (await shard.admit(waiting.member, waiting.ticket, "rotated-key")).state;
      },
      { timeout: 4500, interval: 1100 },
    )
    .toBe("admitted");
});
it("以前の回の割当を持つ人が一緒に来ても、その秒の発行数だけを使う", async () => {
  const { shard, config } = await room(3);
  const a = await shard.join(config, "a", crypto.randomUUID()),
    b = await shard.join(config, "b", crypto.randomUUID());
  const at = now().getTime();
  const snapshot: Snapshot = { at, state: "waiting", frontier: b, bands: [], rate: 1 };
  const grant = { revision: 1, snapshot, tickets: [a.ticket, b.ticket], window: at, quota: 1 };
  await shard.apply(grant);
  await runInDurableObject(shard, (_, ctx) => {
    const writeDataPoint = vi.fn();
    const local = new QueueShard(ctx, { BUSINESS_METRICS: { writeDataPoint } });
    const issued = local.admit("a", a.ticket, "key");
    expect(issued).toMatchObject({ state: "admitted", joined: a.joined });
    expect(local.admit("a", a.ticket, "key")).toEqual(issued);
    expect(writeDataPoint.mock.calls).toEqual([[{ indexes: ["admitted"], blobs: ["admitted"], doubles: [1] }]]);
  });
  await shard.apply(grant);
  expect((await shard.admit("b", b.ticket, "key")).state).toBe("waiting");
});

// 在庫と販売状態を順に変え、各段階で別の DO から読む。手元の83msの8倍を超えた CI 実測2661msの約3倍を取る。
it("残りが0なら売り切れ、席が戻れば再開し、運営による停止と終了は在庫に優先する", async () => {
  const { shard, coordinator, config, tick, type } = await room(1);
  await shard.join(config, "member", crypto.randomUUID());
  const pool = exports.StockPool.getByName(inventoryName(config.performance, type, 0));
  await pool.initialize(2);
  await pool.hold({ holdId: "hold", memberId: "buyer", expiresAt: now().getTime() + 60000 }, 2);
  await tick();
  expect((await shard.snapshot())?.state).toBe("sold_out");
  await coordinator.setStatus("paused", 1);
  await pool.release("hold");
  await tick();
  expect((await shard.snapshot())?.state).toBe("paused");
  await coordinator.setStatus("on_sale", 2);
  await coordinator.setStatus("paused", 1);
  expect((await shard.snapshot())?.state).toBe("waiting");
  await coordinator.setStatus("closed");
  expect((await shard.snapshot())?.state).toBe("closed");
}, 8_000);
