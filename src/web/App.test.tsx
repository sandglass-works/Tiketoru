import { expect, it } from "vitest";
import { render } from "vitest-browser-react";
import { App } from "./App.tsx";

it("トップ画面の見出しが表示される", async () => {
  const screen = await render(<App />);
  await expect.element(screen.getByRole("heading", { level: 1, name: "Tiketoru" })).toBeVisible();
});
