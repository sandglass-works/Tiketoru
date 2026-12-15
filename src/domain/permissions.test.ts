import { expect, it } from "vitest";
import { can, permissions } from "./permissions.ts";

it("会員・運営スタッフ・入場口の端末の操作を分離する", () => {
  const expected = {
    member: ["readSelf", "endSession", "shop"],
    staff: [
      "registerPerformance",
      "pauseSales",
      "resumeSales",
      "refundOrder",
      "readInventory",
      "restoreInventory",
      "runOperations",
    ],
    gate: ["recordEntry"],
  } as const;
  const all = Object.values(expected).flat();
  expect(all.toSorted()).toEqual(Object.keys(permissions).sort());
  for (const role of ["member", "staff", "gate"] as const) {
    expect(all.filter((permission) => can({ role }, permission))).toEqual(expected[role]);
  }
});
