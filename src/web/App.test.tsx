import { afterEach, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { createMemoryHistory } from "@tanstack/react-router";
import { App } from "./App.tsx";
import { now } from "../lib/time.ts";

const eventId = crypto.randomUUID(),
  dateId = crypto.randomUUID(),
  sectionId = crypto.randomUUID(),
  seatId = crypto.randomUUID(),
  orderId = crypto.randomUUID(),
  ticketId = crypto.randomUUID();
const expiresAt = new Date(now().getTime() + 600000).toISOString();
afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});
it("メールとコードでログインし、待合室の指示を待って席を買い、確定した注文の QR を開ける", async () => {
  let signedIn = false,
    joined = false,
    polls = 0;
  const requests: Request[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    requests.push(request);
    const path = new URL(request.url).pathname.slice(4);
    if (path === "/me")
      return signedIn
        ? Response.json({ id: "member", email: "test@example.com" })
        : Response.json({ code: "unauthenticated", title: "ログインが必要です" }, { status: 401 });
    if (path === "/events") return Response.json([{ id: eventId, name: "春の公演" }]);
    if (path === "/events/" + eventId)
      return Response.json({ id: eventId, name: "春の公演", performances: [{ id: dateId }] });
    const base = "/performances/" + dateId;
    if (path === base)
      return Response.json({
        startsAt: expiresAt,
        saleStartsAt: expiresAt,
        saleEndsAt: expiresAt,
        venue: { name: "北会場" },
        ticketTypes: [],
        perAccountLimit: 2,
      });
    if (path === "/auth/challenge") return Response.json({ local: true, siteKey: "", login: "", queue: "" });
    if (path === "/auth/login-codes") return new Response(null, { status: 202 });
    if (path === "/auth/sessions") {
      signedIn = true;
      return new Response(null, { status: 204 });
    }
    if (path === base + "/queue") {
      if (request.method === "POST") {
        joined = true;
        return new Response(null, { status: 201 });
      }
      if (!joined) return Response.json({ code: "not_admitted", title: "入場が必要です" }, { status: 401 });
      polls++;
      return Response.json({ state: polls === 1 ? "waiting" : "admitted", pollAfterMs: 150, ahead: 2, etaSeconds: 8 });
    }
    if (path === base + "/shopping") return Response.json({ expiresAt }, { status: 201 });
    if (path === base + "/sections")
      return Response.json({ sections: [{ sectionId, name: "西区画", available: 1 }], general: [] });
    if (path.endsWith("/seats"))
      return Response.json({ availableSeats: [seatId], seats: [{ seatId, name: "西1番", priceYen: 1000 }] });
    if (path.endsWith("/holds"))
      return Response.json(
        {
          holdId: dateId + "." + seatId,
          totalYen: 1000,
          expiresAt,
          items: [{ seatId, ticketTypeId: seatId, priceYen: 1000 }],
        },
        { status: 201 },
      );
    if (path === "/orders") return Response.json({ orderId, expiresAt }, { status: 201 });
    if (path === "/orders/" + orderId)
      return Response.json({ orderId, status: "confirmed", totalYen: 1000, expiresAt });
    const ticket = {
      orderId,
      ticketId,
      eventName: "春の公演",
      startsAt: expiresAt,
      seatName: "西1番",
      sectionName: "西区画",
      status: "valid",
    };
    if (path === "/me/tickets") return Response.json({ tickets: [ticket] });
    if (path === "/tickets/" + ticketId) return Response.json({ ...ticket, qr: "signed-sample" });
    throw new Error("未定義のテスト経路 " + path);
  });
  const screen = await render(<App history={createMemoryHistory({ initialEntries: ["/"] })} />);
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  await screen.getByRole("link", { name: /春の公演/ }).click();
  await screen.getByRole("link", { name: "待合室へ" }).click();
  await screen.getByLabelText("メールアドレス", { exact: true }).fill("test@example.com");
  await button("コードを送る").click();
  await screen.getByLabelText("6桁のログインコード").fill("123456");
  await button("ログイン").click();
  await button("待合室に並ぶ").click();
  await button("席を選ぶ").click();
  expect(polls).toBe(2);
  await screen.getByRole("button", { name: /西区画/ }).click();
  await screen.getByRole("button", { name: /西1番/ }).click();
  await button("仮押さえする").click();
  await expect.element(screen.getByText("仮押さえ期限", { exact: true })).toBeVisible();
  await button("決済に進む").click();
  await screen.getByRole("link", { name: "この注文のチケットを見る" }).click();
  await screen.getByRole("link", { name: /西1番/ }).click();
  await expect.element(screen.getByRole("img", { name: "入場用QRコード" })).toBeVisible();
  expect(document.title).toContain("入場用チケット");
  expect(requests.filter((r) => r.method === "POST" && r.headers.has("Idempotency-Key"))).toHaveLength(4);
});
it("Checkout から直接戻った場合も注文を照会し、返金待ちならチケットを案内しない", async () => {
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/api/me")
      return Response.json({ id: "member", email: "test@example.com" });
    if (request.method === "GET" && path === "/api/orders/" + orderId)
      return Response.json({ orderId, status: "refund_pending", totalYen: 1000, expiresAt });
    throw new Error("未定義のテスト経路 " + request.method + " " + path);
  });
  const screen = await render(<App history={createMemoryHistory({ initialEntries: ["/orders/" + orderId] })} />);
  await expect.element(screen.getByRole("status")).toHaveTextContent("返金手続き中");
  expect(screen.getByRole("link", { name: "この注文のチケットを見る" }).query()).toBeNull();
});
