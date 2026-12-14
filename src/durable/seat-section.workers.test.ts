import { exports } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { now } from "../lib/time.ts";

async function section() {
  const stub = exports.SeatSection.getByName(crypto.randomUUID());
  await stub.initialize(["A", "B"]);
  return stub;
}

function request(holdId: string, expiresAt = now().getTime() + 60000) {
  return { holdId, memberId: holdId, expiresAt };
}

it("同じ席を別々の RPC で同時に取り合うと1件だけが成功する", async () => {
  const seats = await section();
  const attempts = Array.from({ length: 12 }, (_, i) => request(String(i)));
  const results = await Promise.all(attempts.map((r) => seats.hold(r, ["A"])));
  expect(results.filter((state) => state === "held")).toHaveLength(1);
  expect(results.filter((state) => state === "unavailable")).toHaveLength(11);
  const winner = attempts[results.indexOf("held")];
  if (!winner) throw new Error("勝者が必要です");
  expect(await seats.hold(winner, ["A"])).toBe("held");
  expect(await seats.hold(winner, ["B"])).toBe("conflict");
  expect(await seats.hold(request("まとめ買い"), ["B", "A"])).toBe("unavailable");
  await seats.initialize(["B", "A"]);
  expect(await seats.available()).toEqual(["B"]);
  expect(await seats.commit(winner.holdId)).toBe(true);
  await evictDurableObject(seats);
  expect(await seats.commit(winner.holdId)).toBe(true);
  expect(await seats.release(winner.holdId)).toBe(false);
  expect(await seats.void(winner.holdId)).toBe(true);
  expect(await seats.hold(request("次"), ["B", "A"])).toBe("held");
  expect(await seats.void(winner.holdId)).toBe(true);
  expect(await seats.available()).toEqual([]);
});

it("早い期限の延長・解放でアラームが次の期限へ移る", async () => {
  const seats = await section();
  const first = request("a");
  const second = request("b", first.expiresAt + 60000);
  await seats.hold(first, ["A"]);
  await seats.hold(second, ["B"]);
  const alarm = () => runInDurableObject(seats, (_, ctx) => ctx.storage.getAlarm());
  expect(await alarm()).toBe(first.expiresAt);
  await seats.extend(first.holdId, second.expiresAt + 1);
  expect(await alarm()).toBe(second.expiresAt);
  expect(await runDurableObjectAlarm(seats)).toBe(true);
  expect(await alarm()).toBe(second.expiresAt);
  await seats.release(second.holdId);
  expect(await alarm()).toBe(second.expiresAt + 1);
  await seats.release(first.holdId);
  expect(await alarm()).toBeNull();
});

it.each(["読む", "確定", "アラーム"] as const)(
  "アラーム配送前に期限が過ぎ、最初の操作が%sでも再販売できる",
  async (first) => {
    const seats = await section();
    await seats.hold(request("old"), ["A"]);
    // 配送を待たず期限だけを過去へ移し、実時間の待ち合わせに依存しない。
    await runInDurableObject(seats, (_, ctx) => {
      ctx.storage.sql.exec("UPDATE holds SET expiresAt = 1 WHERE holdId = 'old'");
    });
    if (first === "読む") expect(await seats.available()).toEqual(["A", "B"]);
    if (first === "確定") expect(await seats.commit("old")).toBe(false);
    if (first === "アラーム") expect(await runDurableObjectAlarm(seats)).toBe(true);
    expect(await seats.hold(request("new"), ["A"])).toBe("held");
    expect(await seats.commit("old")).toBe(false);
    expect(await seats.extend("old", request("later").expiresAt)).toBe(false);
    expect(await seats.release("old")).toBe(false);
    expect(await seats.available()).toEqual(["B"]);
  },
);

it("期限内の確定とアラームが同時に届いても販売済みを解放しない", async () => {
  const seats = await section();
  await seats.hold(request("paid"), ["A"]);
  await seats.hold(request("later"), ["B"]);
  const [committed] = await Promise.all([seats.commit("paid"), runDurableObjectAlarm(seats)]);
  expect(committed).toBe(true);
  expect(await seats.sold()).toEqual([{ seatId: "A", memberId: "paid", holdId: "paid" }]);
});

it("不整合な復元を途中で取り消し、以前の区画を丸ごと保つ", async () => {
  const seats = await section();
  await seats.hold(request("kept"), ["A"]);
  await runInDurableObject(seats, async (instance) => {
    await expect(instance.restore(["A", "B"], [{ ...request("invalid"), seatId: "C" }])).rejects.toThrow("対象の席");
  });
  expect(await seats.available()).toEqual(["B"]);
  expect(await seats.commit("kept")).toBe(true);
});

it("取り合いに負けた席は相手が解放しても最初の要求の結果に残る", async () => {
  const stub = await section();
  await stub.hold(request("先の会員"), ["B"]);
  const later = request("後の会員");
  const result = await stub.trySeats(later, ["A", "B"]);
  expect(result).toEqual({ state: "unavailable", unavailableSeats: ["B"] });
  await stub.release("先の会員");
  await evictDurableObject(stub);
  expect(await stub.trySeats(later, ["A", "B"])).toEqual(result);
  expect(await stub.available()).toEqual(["A", "B"]);
});
