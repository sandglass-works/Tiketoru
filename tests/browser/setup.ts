import { beforeEach } from "vitest";
import { cdp } from "vitest/browser";
import "../../src/web/app.css";

// 直前のテストで残ったホバーが次の画面の初期状態を変えないようにする。
beforeEach(async () => {
  await cdp().send("Input.dispatchMouseEvent", { type: "mouseMoved", x: -1, y: -1 });
});
