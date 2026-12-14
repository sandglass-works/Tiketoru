import { afterEach, expect, it, vi } from "vitest";
import { createMemoryHistory } from "@tanstack/react-router";
import { render } from "vitest-browser-react";
import { App } from "../App.tsx";
import { now } from "../../lib/time.ts";

const id = crypto.randomUUID(),
  section = crypto.randomUUID(),
  first = crypto.randomUUID(),
  second = crypto.randomUUID();
afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});
it("競合した席だけを外し、残った選択で取り直せる", async () => {
  const attempts: string[][] = [];
  vi.stubGlobal("fetch", async (req: Request) => {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/me")) return Response.json({ id: "member" });
    if (path.endsWith("/sections"))
      return Response.json({ sections: [{ sectionId: section, name: "東", available: 2 }], general: [] });
    if (path.endsWith("/seats"))
      return Response.json({
        availableSeats: attempts.length ? [second] : [first, second],
        seats: [
          { seatId: first, name: "甲", priceYen: 100 },
          { seatId: second, name: "乙", priceYen: 100 },
        ],
      });
    if (path.endsWith("/holds")) {
      const input: unknown = await req.json();
      if (!input || typeof input !== "object" || !("seats" in input) || !Array.isArray(input.seats))
        throw new Error("座席の要求が必要です");
      attempts.push(input.seats.map(String));
      if (attempts.length === 1)
        return Response.json({ code: "seat_taken", title: "競合", unavailableSeats: [first] }, { status: 409 });
      return Response.json({
        holdId: id + "." + section,
        expiresAt: new Date(now().getTime() + 60000).toISOString(),
        totalYen: 100,
        items: [{ seatId: second, ticketTypeId: section, priceYen: 100 }],
      });
    }
    return Response.json({ perAccountLimit: 2, ticketTypes: [] });
  });
  const screen = await render(
    <App history={createMemoryHistory({ initialEntries: ["/performances/" + id + "/seats"] })} />,
  );
  await screen.getByRole("button", { name: /東/ }).click();
  const seatA = screen.getByRole("button", { name: /甲/ }),
    seatB = screen.getByRole("button", { name: /乙/ });
  await seatA.click();
  await seatB.click();
  const hold = screen.getByRole("button", { name: "仮押さえする" });
  await hold.click();
  await expect.element(seatA).toBeDisabled();
  await expect.element(seatB).toHaveAttribute("aria-pressed", "true");
  await hold.click();
  await expect.element(screen.getByRole("heading", { name: "仮押さえの確認" })).toBeVisible();
  expect(attempts[1]).toEqual([second]);
});
it("再読み込みした仮押さえが期限切れなら決済を開始できない", async () => {
  sessionStorage.setItem(
    "purchase:hold:member:" + id,
    JSON.stringify({ holdId: id + "." + section, expiresAt: new Date(0).toISOString(), totalYen: 100, items: [] }),
  );
  vi.stubGlobal("fetch", async () => Response.json({ id: "member" }));
  const screen = await render(
    <App history={createMemoryHistory({ initialEntries: ["/performances/" + id + "/seats"] })} />,
  );
  await expect.element(screen.getByRole("button", { name: "決済に進む" })).toBeDisabled();
  await expect.element(screen.getByText("仮押さえの期限が過ぎました")).toBeVisible();
});
