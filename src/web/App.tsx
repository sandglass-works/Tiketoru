import { useEffect, useState } from "react";
import { QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  RouterProvider,
  useRouterState,
  useNavigate,
  type RouterHistory,
} from "@tanstack/react-router";
import { z } from "zod";
import { buyerApi } from "./api/client.ts";
import { FeedbackProvider } from "./components/feedback.tsx";
import { Form, Icon, SubmitButton, EmptyState, completed } from "./components/parts.tsx";
import { copy } from "./copy/purchase.ts";
import { Catalog, EventPage } from "./pages/catalog.tsx";
import { MemberPage, useMember } from "./pages/member.tsx";
import { WaitingRoom } from "./pages/queue.tsx";
import { SeatPage } from "./pages/seats.tsx";
import { OrderPage, TicketPage, Tickets } from "./pages/settlement.tsx";
import { Gallery } from "./pages/gallery.tsx";

function Shell() {
  const member = useMember(),
    cache = useQueryClient(),
    navigate = useNavigate();
  const title = useRouterState({ select: (s) => titles[s.matches.at(-1)?.routeId ?? ""] ?? "公演" });
  useEffect(() => {
    document.title = title + " | Tiketoru";
  }, [title]);
  return (
    <FeedbackProvider>
      <header>
        <div className="mast">
          <Link className="brand" to="/">
            <Icon kind="ticket" />
            Tiketoru
          </Link>
          <nav aria-label="メインメニュー">
            <Link to="/">{copy.catalog}</Link>
            <Link to="/tickets" search={{}}>
              {copy.tickets}
            </Link>
            {member.data && (
              <Form
                action={async () => {
                  await buyerApi.logout();
                  await cache.cancelQueries();
                  cache.setQueryData(["member"], null);
                  cache.removeQueries({ predicate: (query) => query.queryKey[0] !== "member" });
                  for (const key of Object.keys(sessionStorage))
                    if (key.startsWith("purchase:")) sessionStorage.removeItem(key);
                  await navigate({ to: "/" });
                  return completed;
                }}
              >
                <SubmitButton>ログアウト</SubmitButton>
              </Form>
            )}
          </nav>
        </div>
      </header>
      <main>
        <Outlet />
      </main>
    </FeedbackProvider>
  );
}
const root = createRootRoute({ component: Shell, notFoundComponent: () => <EmptyState>{copy.missing}</EmptyState> });
const index = createRoute({ getParentRoute: () => root, path: "/", component: Catalog });
const event = createRoute({ getParentRoute: () => root, path: "events/$id", component: Event });
function Event() {
  return <EventPage id={event.useParams().id} />;
}
const queue = createRoute({ getParentRoute: () => root, path: "performances/$id/queue", component: Queue });
function Queue() {
  const { id } = queue.useParams();
  return <MemberPage>{(member) => <WaitingRoom key={id} id={id} member={member} />}</MemberPage>;
}
const seats = createRoute({ getParentRoute: () => root, path: "performances/$id/seats", component: Seats });
function Seats() {
  const { id } = seats.useParams();
  return <MemberPage>{(member) => <SeatPage key={id} id={id} member={member} />}</MemberPage>;
}
const order = createRoute({ getParentRoute: () => root, path: "orders/$id", component: Order });
function Order() {
  const { id } = order.useParams();
  return <MemberPage>{(member) => <OrderPage key={id} id={id} member={member} />}</MemberPage>;
}
const tickets = createRoute({
  getParentRoute: () => root,
  path: "tickets",
  validateSearch: z.object({ order: z.uuid().optional().catch(undefined) }),
  component: Wallet,
});
function Wallet() {
  const { order } = tickets.useSearch();
  return <MemberPage>{(member) => <Tickets member={member} order={order} />}</MemberPage>;
}
const ticket = createRoute({ getParentRoute: () => root, path: "tickets/$id", component: Ticket });
function Ticket() {
  const { id } = ticket.useParams();
  return <MemberPage>{(member) => <TicketPage id={id} member={member} />}</MemberPage>;
}
const gallery = createRoute({ getParentRoute: () => root, path: "parts", component: Gallery });
const tree = root.addChildren([
  index,
  event,
  queue,
  seats,
  order,
  tickets,
  ticket,
  ...(import.meta.env.DEV ? [gallery] : []),
]);
const titles: Record<string, string> = {
  "/": copy.catalog,
  "/events/$id": "公演詳細",
  "/performances/$id/queue": "待合室",
  "/performances/$id/seats": "席の選択",
  "/orders/$id": "注文結果",
  "/tickets": copy.tickets,
  "/tickets/$id": "入場用チケット",
  "/parts": "部品の見本",
};
function makeRouter(history?: RouterHistory) {
  return createRouter({ routeTree: tree, history, defaultPendingMs: 0 });
}
declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof makeRouter>;
  }
}
export function App({ history }: { history?: RouterHistory } = {}) {
  const [router] = useState(() => makeRouter(history));
  const [cache] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false },
          mutations: { retry: false },
        },
      }),
  );
  return (
    <QueryClientProvider client={cache}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
}
