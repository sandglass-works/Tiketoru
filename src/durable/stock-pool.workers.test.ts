import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { stockPools } from "../domain/inventory-layout.ts";
import { inventoryName } from "../domain/inventory.ts";
import { now } from "../lib/time.ts";
import { holdStock, stockPool } from "./stock-routing.ts";

function request(holdId: string) {
  return { holdId, memberId: "会員", expiresAt: now().getTime() + 60000 };
}

async function layout() {
  const performance = crypto.randomUUID();
  const pools = stockPools(performance, "一般", 2001);
  const [first, second] = pools;
  if (!first || !second) throw new Error("2分割の公演が必要です");
  const a = stockPool(first),
    b = stockPool(second);
  await Promise.all([a.initialize(first.capacity), b.initialize(second.capacity)]);
  const hold = (id: string, qty: number) => holdStock(performance, "一般", 2001, request(id), qty);
  return { a, b, hold, source: inventoryName(performance, "一般", second.part) };
}

it("単独で足りる分割へ回し、先に断られた分割に空きが戻っても二重に押さえない", async () => {
  const { a, b, hold } = await layout();
  await a.hold(request("先客"), 1001);
  expect(await hold("a", 3)).toEqual({ state: "held", part: 1 });
  await a.release("先客");
  expect(await hold("a", 3)).toEqual({ state: "held", part: 1 });
  expect(await a.counts()).toEqual({ capacity: 1001, held: 0, sold: 0, available: 1001 });
  expect(await b.counts()).toEqual({ capacity: 1000, held: 3, sold: 0, available: 997 });
});

it("残り2枚と1枚を集める。同時再送・再起動・確定・返金でも枚数を保つ", async () => {
  const { a, b, hold } = await layout();
  await a.hold(request("保留"), 999);
  await b.hold(request("販売"), 999);
  await b.commit("販売");
  const results = await Promise.all([hold("最後", 3), hold("最後", 3)]);
  expect(results).toEqual(Array(2).fill({ state: "held", part: 0 }));
  expect(await hold("最後", 2)).toMatchObject({ state: "conflict" });
  expect(await a.counts()).toEqual({ capacity: 1002, held: 1002, sold: 0, available: 0 });
  expect(await b.counts()).toEqual({ capacity: 999, held: 0, sold: 999, available: 0 });
  expect(await hold("超過", 1)).toMatchObject({ state: "sold_out" });
  expect(await a.commit("最後")).toBe(true);
  await evictDurableObject(a);
  expect(await a.commit("最後")).toBe(true);
  expect(await a.void("最後")).toBe(true);
  expect(await a.void("最後")).toBe(true);
  expect(await a.counts()).toEqual({ capacity: 1002, held: 999, sold: 0, available: 3 });
});

it("移送元の減算後に中断しても、累計で回収できる。逆順や重複の受領でも増えない", async () => {
  const { a, b, source } = await layout();
  await b.hold(request("残す"), 2);
  const earlier = await b.takeFree("一回目");
  expect(earlier).toBe(998);
  await evictDurableObject(b);
  await b.release("残す");
  expect(await b.takeFree("一回目")).toBe(earlier);
  const later = await b.takeFree("二回目");
  expect(later).toBe(1000);
  for (const message of [later, earlier, later]) await a.receiveFree(source, message);
  expect(await a.counts()).toEqual({ capacity: 2001, held: 0, sold: 0, available: 2001 });
  expect(await b.counts()).toEqual({ capacity: 0, held: 0, sold: 0, available: 0 });
});

it("期限切れの枚数は次の書き込みで戻り、古い確定が届いても在庫は増減しない", async () => {
  const { b } = await layout();
  await b.hold(request("期限"), 1000);
  await runInDurableObject(b, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE holds SET expiresAt=0");
  });
  expect(await b.hold(request("次"), 1000)).toBe("held");
  expect(await b.commit("期限")).toBe(false);
  expect(await b.counts()).toEqual({ capacity: 1000, held: 1000, sold: 0, available: 0 });
});

it("最初の分割で不足を記録した後に中断しても、再送で期限を延ばして別の分割を押さえられない", async () => {
  const { a, b, hold } = await layout();
  await a.hold(request("先客"), 1001);
  expect(await a.hold(request("a"), 1)).toBe("unavailable");
  await runInDurableObject(a, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE holds SET expiresAt=1 WHERE holdId='a'");
  });
  expect(await hold("a", 1)).toEqual({ state: "expired", part: 1 });
  expect((await b.counts()).held).toBe(0);
});
