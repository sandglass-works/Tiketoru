import { expect, it } from "vitest";
import { continuePayment } from "./payment.ts";
it.each([undefined, "https://example.com/checkout"])(
  "注文画面を開いてから、決済サービスの案内がある場合だけ移動する",
  async (nextAction) => {
    const visited: string[] = [];
    await continuePayment(
      { nextAction },
      async () => {
        await Promise.resolve();
        visited.push("注文");
      },
      (url) => visited.push(url),
    );
    expect(visited).toEqual(nextAction ? ["注文", nextAction] : ["注文"]);
  },
);
