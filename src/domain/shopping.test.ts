import { expect, it } from "vitest";
import { withinLimit } from "./shopping.ts";

it("確定済みに移った仮押さえを二重に数えず、上限ちょうどまで受け付ける", () => {
  const count = { quantity: 2, limit: 4, confirmedIds: ["sold"] };
  const active = [
    { holdId: "sold", quantity: 2 },
    { holdId: "held", quantity: 1 },
  ];
  expect(withinLimit(count, active, 1)).toBe(true);
  expect(withinLimit(count, active, 2)).toBe(false);
});
