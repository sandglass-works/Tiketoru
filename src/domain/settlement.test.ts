import { expect, it } from "vitest";
import { orderSources, paymentSources } from "./settlement.ts";

it("期限切れと取り消し済みの注文に許す次の遷移は返金待ちだけ", () => {
  for (const closed of ["expired", "canceled"] as const) {
    expect(
      Object.entries(orderSources)
        .filter(([, sources]) => sources.includes(closed))
        .map(([status]) => status),
    ).toEqual(["refund_pending"]);
  }
  expect(Object.values(orderSources).some((sources) => sources.includes("refunded"))).toBe(false);
});

it("成功が先に届いても古い通知で決済を戻さず、途中の通知が欠けても成功を受け取る", () => {
  expect(Object.values(paymentSources).some((sources) => sources.includes("succeeded"))).toBe(false);
  for (const source of ["created", "requires_action", "processing", "unknown"] as const)
    expect(paymentSources.succeeded).toContain(source);
});
