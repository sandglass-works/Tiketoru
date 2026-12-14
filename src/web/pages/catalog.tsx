import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { buyerApi } from "../api/client.ts";
import { DataView, EmptyState, Heading } from "../components/parts.tsx";
import { copy } from "../copy/purchase.ts";
import { formatDateTime, yen } from "../format.ts";

export function Catalog() {
  const events = useQuery({ queryKey: ["events"], queryFn: ({ signal }) => buyerApi.events(signal) });
  return (
    <>
      <Heading kind="calendar">{copy.catalog}</Heading>
      <DataView query={events}>
        {(rows) =>
          rows.length ? (
            <ul className="event-list">
              {rows.map((row) => (
                <li key={row.id}>
                  <Link to="/events/$id" params={{ id: row.id }} className="event-card">
                    <span className="ticket-mark" aria-hidden="true">
                      ♪
                    </span>
                    <strong>{row.name}</strong>
                    <span aria-hidden="true">→</span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState>{copy.emptyEvents}</EmptyState>
          )
        }
      </DataView>
    </>
  );
}
export function EventPage({ id }: { id: string }) {
  const event = useQuery({ queryKey: ["event", id], queryFn: ({ signal }) => buyerApi.event(id, signal) });
  return (
    <DataView query={event}>
      {(row) => (
        <>
          <Heading kind="calendar">{row.name}</Heading>
          {row.performances.length ? (
            row.performances.map((date) => <Performance key={date.id} id={date.id} />)
          ) : (
            <EmptyState>{copy.emptyDates}</EmptyState>
          )}
        </>
      )}
    </DataView>
  );
}
function Performance({ id }: { id: string }) {
  const query = useQuery({ queryKey: ["performance", id], queryFn: ({ signal }) => buyerApi.date(id, signal) });
  return (
    <DataView query={query}>
      {(date) => (
        <section className="panel">
          <Heading kind="clock" level={2}>
            {formatDateTime(date.startsAt)}
          </Heading>
          <p>{date.venue.name}</p>
          <ul className="prices">
            {date.ticketTypes.map((type) => (
              <li key={type.id}>
                {type.kind === "reserved" ? "指定席" : "自由席"} <strong>{yen(type.priceYen)}</strong>
              </li>
            ))}
          </ul>
          <p className="note">
            販売期間 {formatDateTime(date.saleStartsAt)} ～ {formatDateTime(date.saleEndsAt)}
          </p>
          {date.status === "closed" ? (
            <strong>販売終了</strong>
          ) : (
            <Link className="primary" to="/performances/$id/queue" params={{ id }}>
              待合室へ
            </Link>
          )}
        </section>
      )}
    </DataView>
  );
}
