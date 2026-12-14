import { expect, it } from "vitest";
import { decideHold, inventoryName, nextHoldState, type HoldRecord } from "./inventory.ts";

const held: HoldRecord = { holdId: "h", memberId: "m", target: "2", quantity: 2, state: "held", expiresAt: 100 };

it("期限ちょうどから新規・既存とも失効し、延長も確定もできない", () => {
  for (const time of [99, 100, 101]) {
    const alive = time < held.expiresAt;
    for (const previous of [undefined, held]) {
      expect(decideHold(previous, held, held.target, 2, 2, time, false)).toBe(alive ? "held" : "expired");
    }
    expect(nextHoldState(held, "commit", time)).toBe(alive ? "sold" : null);
    expect(nextHoldState(held, "extend", time)).toBe(alive ? "held" : null);
  }
});

it("同じ ID は対象・会員に結びつき、寄せ直しまで分割の不足判定を保つ", () => {
  const short = { ...held, state: "unavailable" } as const;
  expect(decideHold(held, { ...held, memberId: "other" }, "2", 2, 2, 0, false)).toBe("conflict");
  expect(decideHold(held, held, "1", 1, 2, 0, false)).toBe("conflict");
  expect(decideHold(undefined, held, "2", 2, 1, 0, false)).toBe("unavailable");
  expect(decideHold(short, held, "2", 2, 2, 0, false)).toBe("unavailable");
  expect(decideHold(short, held, "2", 2, 2, 0, true)).toBe("held");
  expect(decideHold(short, held, "2", 2, 1, 0, true)).toBe("sold_out");
  expect(decideHold(short, { ...held, expiresAt: 200 }, "2", 2, 2, 100, true)).toBe("expired");
});

it("確定と無効化は再送でき、無効化済みを再送しても席を取り戻さない", () => {
  for (const state of ["held", "sold", "void", "released", "expired", "unavailable", "sold_out"] as const) {
    const row = { ...held, state };
    expect(nextHoldState(row, "commit", 0)).toBe(
      ({ held: "sold", sold: "sold", void: "void" } as Record<string, string>)[state] ?? null,
    );
    expect(nextHoldState(row, "void", 0)).toBe(state === "sold" || state === "void" ? "void" : null);
    expect(nextHoldState(row, "release", 0)).toBe(state === "held" || state === "released" ? "released" : null);
  }
});

it("空の識別子と、整数で表せない期限・枚数を拒否する", () => {
  for (const invalid of [{ holdId: "" }, { memberId: "" }, { expiresAt: NaN }, { expiresAt: 1.5 }]) {
    expect(() => decideHold(undefined, { ...held, ...invalid }, "1", 1, 1, 0, false)).toThrow(
      "仮押さえの識別子・期限・枚数",
    );
  }
  for (const quantity of [-1, 0, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => decideHold(undefined, held, "1", quantity, 100, 0, false)).toThrow(RangeError);
  }
  expect(decideHold(undefined, held, "1", 1, 1, 0, false)).toBe("held");
  for (const state of ["sold", "released", "expired", "void", "sold_out"] as const) {
    expect(decideHold({ ...held, state }, held, "2", 2, 10, 101, true)).toBe(state);
    expect(nextHoldState({ ...held, state }, "extend", 0)).toBeNull();
  }
});

it("日程・区画・分割番号のどれが変わっても別の在庫になる", () => {
  const names = [
    inventoryName("a:b", "c", 0),
    inventoryName("a", "b:c", 0),
    inventoryName("a", "b:c", 1),
    inventoryName("x", "b:c", 0),
  ];
  expect(new Set(names).size).toBe(4);
});
