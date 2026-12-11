import { describe, expect, expectTypeOf, it } from "vitest";
import { isAllowed } from "./collections.ts";

const KINDS = ["seat", "standing"] as const;

describe("isAllowed", () => {
  it("許可値なら true で、型を区分値に絞る", () => {
    const v: unknown = "seat";
    expect(isAllowed(KINDS, v)).toBe(true);
    if (isAllowed(KINDS, v)) expectTypeOf(v).toEqualTypeOf<"seat" | "standing">();
  });

  it.each([["box"], [""], [null], [undefined], [1], [["seat"]]])("許可値でない %j は false", (v) => {
    expect(isAllowed(KINDS, v)).toBe(false);
  });
});
