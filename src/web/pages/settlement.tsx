import { useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { buyerApi, type Receipt } from "../api/client.ts";
import { copy, orderLabels, ticketLabels } from "../copy/purchase.ts";
import { QRCodeSVG } from "qrcode.react";
import {
  ActionRow,
  ConfirmDialog,
  DataView,
  EmptyState,
  Form,
  Heading,
  Note,
  SubmitButton,
  completed,
} from "../components/parts.tsx";
import { continuePayment } from "../api/payment.ts";
import { formatDateTime, useRemaining, yen } from "../format.ts";

export function Hold({ held, clear }: { held: Receipt; clear: () => void }) {
  const navigate = useNavigate();
  const remaining = useRemaining(held.expiresAt);
  return (
    <section className="panel narrow">
      <Heading kind="ticket">仮押さえの確認</Heading>
      <dl>
        <dt>座席</dt>
        <dd>
          {held.seatLabels?.length
            ? held.seatLabels.join("、")
            : held.items.some((item) => item.seatId)
              ? "指定席"
              : "自由席"}
        </dd>
        <dt>枚数</dt>
        <dd>{held.items.length} 枚</dd>
        <dt>合計</dt>
        <dd>{yen(held.totalYen)}</dd>
        <dt>仮押さえ期限</dt>
        <dd>
          <time dateTime={held.expiresAt}>{formatDateTime(held.expiresAt)}</time>
        </dd>
      </dl>
      <p className="countdown">{remaining.expired ? copy.expired : "残り " + remaining.label}</p>
      <Note why="誤操作防止">{copy.purchaseMail}</Note>
      <Form
        action={async (data) => {
          if (data.get("operation") === "release") {
            if (!remaining.expired) await buyerApi.release(held.holdId);
            clear();
            return completed;
          }
          const payment = await buyerApi.pay(held.holdId);
          await continuePayment(
            payment,
            async () => {
              await navigate({ to: "/orders/$id", params: { id: payment.orderId }, replace: true });
              clear();
            },
            (url) => window.location.assign(url),
          );
          return completed;
        }}
      >
        <ActionRow>
          <SubmitButton disabled={remaining.expired}>決済に進む</SubmitButton>
          <SubmitButton name="operation" value="release">
            席を選び直す
          </SubmitButton>
        </ActionRow>
      </Form>
    </section>
  );
}
export function OrderPage({ id, member }: { id: string; member: string }) {
  const [cancel, setCancel] = useState(false);
  const order = useQuery({
    queryKey: ["order", member, id],
    queryFn: ({ signal }) => buyerApi.order(id, signal),
    refetchInterval: (q) =>
      q.state.status !== "error" &&
      q.state.data &&
      ["pending_payment", "reconciling", "refund_pending"].includes(q.state.data.status)
        ? 5000
        : false,
  });
  return (
    <section className="panel narrow">
      <Heading kind="payment">注文結果</Heading>
      <DataView query={order}>
        {(value) => (
          <>
            <output className="result">{orderLabels[value.status]}</output>
            <dl>
              <dt>合計</dt>
              <dd>{yen(value.totalYen)}</dd>
            </dl>
            {value.status === "confirmed" && (
              <Link className="primary" to="/tickets" search={{ order: id }}>
                この注文のチケットを見る
              </Link>
            )}
            {value.status === "pending_payment" && (
              <PaymentActions
                id={id}
                expiresAt={value.expiresAt}
                canRetry={value.canRetryPayment}
                cancel={() => setCancel(true)}
                refresh={() => order.refetch({ throwOnError: true })}
              />
            )}
            {cancel && (
              <ConfirmDialog
                title={copy.cancel}
                confirm="注文を取りやめる"
                dismiss={() => setCancel(false)}
                action={async () => {
                  await buyerApi.cancel(id);
                  setCancel(false);
                  await order.refetch();
                  return completed;
                }}
              />
            )}
          </>
        )}
      </DataView>
    </section>
  );
}
function PaymentActions({
  id,
  expiresAt,
  canRetry,
  cancel,
  refresh,
}: {
  id: string;
  expiresAt: string;
  canRetry: boolean;
  cancel: () => void;
  refresh: () => Promise<unknown>;
}) {
  const remaining = useRemaining(expiresAt);
  return (
    <>
      <p>支払期限 {formatDateTime(expiresAt)}</p>
      <Form
        action={async () => {
          const payment = await buyerApi.retryPayment(id);
          await continuePayment(payment, refresh, (url) => window.location.assign(url));
          return completed;
        }}
      >
        <ActionRow>
          <button type="button" onClick={cancel}>
            注文を取りやめる
          </button>
          {canRetry && <SubmitButton disabled={remaining.expired}>決済をやり直す</SubmitButton>}
        </ActionRow>
      </Form>
    </>
  );
}

export function Tickets({ member, order }: { member: string; order?: string }) {
  const tickets = useQuery({ queryKey: ["tickets", member], queryFn: ({ signal }) => buyerApi.tickets(signal) });
  return (
    <>
      <Heading kind="ticket">{copy.tickets}</Heading>
      <DataView query={tickets}>
        {(value) => {
          const rows = value.tickets.filter((t) => !order || t.orderId === order);
          return rows.length ? (
            <ul className="ticket-list">
              {rows.map((ticket) => (
                <li key={ticket.ticketId}>
                  <Link to="/tickets/$id" params={{ id: ticket.ticketId }} className="panel ticket-link">
                    <strong>{ticket.eventName}</strong>
                    <span>
                      {formatDateTime(ticket.startsAt)} ・ {ticket.seatName ?? "自由席"}
                    </span>
                    <span>{ticketLabels[ticket.status]} →</span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState>{copy.emptyTickets}</EmptyState>
          );
        }}
      </DataView>
    </>
  );
}
export function TicketPage({ id, member }: { id: string; member: string }) {
  const ticket = useQuery({
    queryKey: ["ticket", member, id],
    queryFn: ({ signal }) => buyerApi.ticket(id, signal),
    gcTime: 0,
    refetchOnWindowFocus: true,
  });
  return (
    <DataView query={ticket}>
      {(value) => (
        <article className="panel pass">
          <Heading kind="ticket">{value.eventName}</Heading>
          <p>{formatDateTime(value.startsAt)}</p>
          <p>
            {value.sectionName} {value.seatName ?? "自由席"}
          </p>
          <strong>{ticketLabels[value.status]}</strong>
          {value.qr && (
            <div className="qr">
              <QRCodeSVG
                value={value.qr}
                size={256}
                marginSize={4}
                title="入場用QRコード"
                aria-label="入場用QRコード"
              />
            </div>
          )}
        </article>
      )}
    </DataView>
  );
}
