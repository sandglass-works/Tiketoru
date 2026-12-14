import { exports } from "cloudflare:workers";
import { runInDurableObject, evictDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { ProviderGate } from "./provider-gate.ts";
import { now } from "../lib/time.ts";

it("同じサービスで容量5件を使い切ると即座に拒否し、解放しても毎秒枠の補充までは通さない", async () => {
  const stub = exports.ProviderGate.getByName(crypto.randomUUID());
  const states = await runInDurableObject(stub, (gate) => {
    const until = now().getTime() + 5000;
    const leases = Array.from({ length: 5 }, () => gate.acquire(until));
    const full = gate.acquire(until);
    const first = leases[0];
    if (!first) throw new Error("最初の枠がありません");
    gate.release(first);
    gate.release(first);
    return { leases, full, afterRelease: gate.acquire(until) };
  });
  expect(new Set(states.leases).size).toBe(5);
  expect(states.leases).not.toContain(null);
  expect([states.full, states.afterRelease]).toEqual([null, null]);
  await scheduler.wait(55);
  expect(await stub.acquire(now().getTime() + 5000)).toEqual(expect.any(String));
});

it("同時枠は再起動をまたぎ、二重解放で増えず、期限で戻る", async () => {
  const stub = exports.ProviderGate.getByName(crypto.randomUUID());
  // 毎秒枠は十分にして、同時枠の境界だけを検査する。
  const limits = { perSecond: 20, capacity: 50, concurrent: 2 };
  const result = await runInDurableObject(stub, (_instance, state) => {
    const gate = new ProviderGate(state, { PAYMENT_LIMITS: JSON.stringify(limits) });
    const time = now().getTime();
    const first = gate.acquire(time + 60000);
    if (!first) throw new Error("枠がありません");
    const second = gate.acquire(time + 60000);
    const full = gate.acquire(time + 60000);
    gate.release(first);
    gate.release(first);
    const replacement = gate.acquire(time + 60000);
    return [second, full, replacement, gate.acquire(time + 60000)];
  });
  expect(result).toEqual([expect.any(String), null, expect.any(String), null]);
  await evictDurableObject(stub);
  const next = await runInDurableObject(stub, (_instance, state) => {
    const gate = new ProviderGate(state, { PAYMENT_LIMITS: JSON.stringify(limits) });
    return gate.acquire(now().getTime() + 5000);
  });
  expect(next).toBeNull();
  const fresh = exports.ProviderGate.getByName(crypto.randomUUID());
  await runInDurableObject(fresh, (_instance, state) => {
    const gate = new ProviderGate(state, { PAYMENT_LIMITS: JSON.stringify({ ...limits, concurrent: 1 }) });
    expect(gate.acquire(now().getTime() + 20)).toEqual(expect.any(String));
    expect(gate.acquire(now().getTime() + 1000)).toBeNull();
  });
  await scheduler.wait(25);
  await runInDurableObject(fresh, (_instance, state) => {
    expect(
      new ProviderGate(state, { PAYMENT_LIMITS: JSON.stringify({ ...limits, concurrent: 1 }) }).acquire(
        now().getTime() + 1000,
      ),
    ).toEqual(expect.any(String));
  });
});

it("Stripe は既定のバケット容量を1件とし、模擬の容量設定を引き継がない", async () => {
  const stub = exports.ProviderGate.getByName("stripe");
  const result = await runInDurableObject(stub, (_instance, state) => {
    const gate = new ProviderGate(state, { PAYMENT_LIMITS: '{"capacity":5}', STRIPE_LIMITS: "{}" });
    const until = now().getTime() + 5000;
    return [gate.acquire(until), gate.acquire(until)];
  });
  expect(result).toEqual([expect.any(String), null]);
});
