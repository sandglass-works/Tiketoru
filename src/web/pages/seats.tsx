import { useState } from "react";
import { useBlocker, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { buyerApi, receiptSchema, shoppingSlot, type Receipt } from "../api/client.ts";
import { HttpProblem } from "../api/transport.ts";
import { copy } from "../copy/purchase.ts";
import {
  DataView,
  EmptyState,
  Field,
  Form,
  Heading,
  SubmitButton,
  ConfirmDialog,
  ActionRow,
  completed,
} from "../components/parts.tsx";
import { yen } from "../format.ts";
import { Hold } from "./settlement.tsx";

function storedReceipt(slot: string) {
  const raw = sessionStorage.getItem(slot);
  try {
    return raw ? receiptSchema.parse(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}
export function SeatPage({ id, member }: { id: string; member: string }) {
  const slot = "purchase:hold:" + member + ":" + id;
  const [held, setHeld] = useState(() => storedReceipt(slot));
  function save(value: Receipt | null) {
    if (value) sessionStorage.setItem(slot, JSON.stringify(value));
    else sessionStorage.removeItem(slot);
    setHeld(value);
  }
  return held ? <Hold held={held} clear={() => save(null)} /> : <Selection id={id} member={member} save={save} />;
}
function Selection({ id, member, save }: { id: string; member: string; save: (value: Receipt) => void }) {
  const [section, setSection] = useState("");
  const [ticketType, setTicketType] = useState("");
  const [quantity, setQuantity] = useState(1);
  const [selected, setSelected] = useState<Record<string, string>>({});
  const seatIds = Object.keys(selected);
  const [taken, setTaken] = useState<string[]>([]);
  const dirty = seatIds.length > 0 || Boolean(ticketType);
  const blocker = useBlocker({ shouldBlockFn: () => dirty, enableBeforeUnload: dirty, withResolver: true });
  const groups = useQuery({ queryKey: ["stock", member, id], queryFn: ({ signal }) => buyerApi.sections(id, signal) });
  const date = useQuery({ queryKey: ["performance", id], queryFn: ({ signal }) => buyerApi.date(id, signal) });
  const seats = useQuery({
    queryKey: ["seats", member, id, section],
    queryFn: ({ signal }) => buyerApi.seats(id, section, signal),
    enabled: !!section,
  });
  function chooseSection(value: string) {
    setTicketType("");
    setSection(value);
  }
  async function reserve() {
    try {
      const held = await buyerApi.hold(
        member,
        id,
        ticketType ? { ticketTypeId: ticketType, quantity } : { seats: seatIds.toSorted() },
      );
      save({ ...held, seatLabels: Object.values(selected) });
    } catch (error) {
      if (error instanceof HttpProblem && error.code === "seat_taken") {
        const unavailable = new Set(error.unavailableSeats);
        setSelected((current) =>
          Object.fromEntries(Object.entries(current).filter(([seat]) => !unavailable.has(seat))),
        );
        setTaken(error.unavailableSeats);
        void seats.refetch();
        const names = error.unavailableSeats.flatMap((seat) => selected[seat] ?? []);
        if (names.length) return { ok: false, message: error.message + "（" + names.join("、") + "）" };
      }
      throw error;
    }
    return { ok: true, message: copy.held };
  }
  if (groups.error instanceof HttpProblem && groups.error.code === "not_admitted")
    return (
      <section className="panel">
        <Heading kind="seat">席の選択</Heading>
        <p>{groups.error.message}</p>
        <Link
          to="/performances/$id/queue"
          params={{ id }}
          onClick={() => sessionStorage.removeItem(shoppingSlot(member, id))}
        >
          待合室へ
        </Link>
      </section>
    );
  return (
    <>
      <Heading kind="seat">席の選択</Heading>
      <DataView query={date}>
        {(performance) => (
          <DataView query={groups}>
            {(stock) => (
              <Form action={reserve}>
                <div className="panel">
                  <Heading level={2} kind="seat">
                    区画・席種
                  </Heading>
                  {!stock.sections.length && !stock.general.length && <EmptyState>{copy.emptyStock}</EmptyState>}
                  <div className="options">
                    {stock.sections.map((group) => (
                      <button
                        type="button"
                        key={group.sectionId}
                        aria-pressed={section === group.sectionId}
                        onClick={() => chooseSection(group.sectionId)}
                      >
                        {group.name} <small>空席 {group.available}</small>
                      </button>
                    ))}
                    {stock.general.map((type) => (
                      <button
                        type="button"
                        key={type.ticketTypeId}
                        disabled={type.available === 0 || seatIds.length > 0}
                        aria-pressed={ticketType === type.ticketTypeId}
                        onClick={() => {
                          setSection("");
                          setTicketType(type.ticketTypeId);
                          setQuantity(1);
                        }}
                      >
                        自由席 {yen(performance.ticketTypes.find((t) => t.id === type.ticketTypeId)?.priceYen ?? 0)}{" "}
                        <small>残り {type.available} 枚</small>
                      </button>
                    ))}
                  </div>
                </div>
                {section && (
                  <section className="panel">
                    <Heading kind="seat" level={2}>
                      座席
                    </Heading>
                    <DataView query={seats}>
                      {(view) => (
                        <SeatList
                          key={section}
                          view={view}
                          selected={selected}
                          taken={taken}
                          limit={performance.perAccountLimit}
                          sectionName={stock.sections.find((s) => s.sectionId === section)?.name ?? ""}
                          change={setSelected}
                        />
                      )}
                    </DataView>
                  </section>
                )}
                {ticketType && (
                  <Field
                    label="枚数"
                    type="number"
                    min={1}
                    max={Math.min(
                      performance.perAccountLimit,
                      stock.general.find((t) => t.ticketTypeId === ticketType)?.available ?? 0,
                    )}
                    required
                    value={quantity || ""}
                    onChange={(e) => setQuantity(e.target.valueAsNumber || 0)}
                  />
                )}
                <ActionRow>
                  {seatIds.length > 0 && <span>{Object.values(selected).join("、")}</span>}
                  <strong>{ticketType ? quantity : seatIds.length} 枚</strong>
                  <SubmitButton disabled={ticketType ? quantity < 1 : !seatIds.length}>仮押さえする</SubmitButton>
                </ActionRow>
              </Form>
            )}
          </DataView>
        )}
      </DataView>
      {blocker.status === "blocked" && (
        <ConfirmDialog
          title={copy.leave}
          confirm="移動する"
          dismiss={blocker.reset}
          action={async () => {
            blocker.proceed();
            return completed;
          }}
        />
      )}
    </>
  );
}
type SeatView = Awaited<ReturnType<typeof buyerApi.seats>>;
function SeatList({
  view,
  sectionName,
  selected,
  taken,
  limit,
  change,
}: {
  view: SeatView;
  selected: Record<string, string>;
  sectionName: string;
  taken: string[];
  limit: number;
  change: (value: Record<string, string>) => void;
}) {
  const [page, setPage] = useState(0);
  const available = new Set(view.availableSeats);
  const count = Object.keys(selected).length;
  const size = 40;
  return (
    <>
      {!available.size && <EmptyState>{copy.emptySeats}</EmptyState>}
      <div className="seat-grid">
        {view.seats.slice(page * size, (page + 1) * size).map((seat) => {
          const checked = Object.hasOwn(selected, seat.seatId);
          return (
            <button
              type="button"
              key={seat.seatId}
              aria-pressed={checked}
              disabled={!checked && (!available.has(seat.seatId) || taken.includes(seat.seatId) || count >= limit)}
              onClick={() => {
                const next = { ...selected };
                if (checked) delete next[seat.seatId];
                else next[seat.seatId] = sectionName + " " + seat.name;
                change(next);
              }}
            >
              {seat.name}
              <small>{yen(seat.priceYen)}</small>
            </button>
          );
        })}
      </div>
      {view.seats.length > size && (
        <nav aria-label="座席のページ">
          <button type="button" disabled={!page} onClick={() => setPage(page - 1)}>
            前の席
          </button>{" "}
          {page + 1} / {Math.ceil(view.seats.length / size)}{" "}
          <button type="button" disabled={(page + 1) * size >= view.seats.length} onClick={() => setPage(page + 1)}>
            次の席
          </button>
        </nav>
      )}
    </>
  );
}
