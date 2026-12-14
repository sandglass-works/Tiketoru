import { useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { buyerApi, shoppingSlot } from "../api/client.ts";
import { HttpProblem } from "../api/transport.ts";
import { copy, queueLabels } from "../copy/purchase.ts";
import { Challenge } from "../components/challenge.tsx";
import { DataView, Form, Heading, SubmitButton, completed } from "../components/parts.tsx";

export function WaitingRoom({ id, member }: { id: string; member: string }) {
  if (sessionStorage.getItem(shoppingSlot(member, id)))
    return (
      <section className="panel narrow">
        <Heading kind="seat">購入手続き</Heading>
        <Link className="primary" to="/performances/$id/seats" params={{ id }}>
          購入を続ける
        </Link>
      </section>
    );
  return <QueueEntry id={id} member={member} />;
}
function QueueEntry({ id, member }: { id: string; member: string }) {
  const navigate = useNavigate();
  const [challenge, setChallenge] = useState(0);
  const query = useQuery({
    queryKey: ["queue", member, id],
    queryFn: async ({ signal }) => {
      try {
        return await buyerApi.queue(id, signal);
      } catch (error) {
        if (error instanceof HttpProblem && error.code === "not_admitted") return null;
        throw error;
      }
    },
    refetchInterval: (query) => {
      const data = query.state.data;
      if (
        query.state.status === "error" ||
        !data ||
        !("pollAfterMs" in data) ||
        ["closed", "admitted", "sold_out"].includes(data.state)
      )
        return false;
      return data.pollAfterMs;
    },
    refetchOnMount: false,
    gcTime: 0,
  });
  return (
    <section className="panel narrow">
      <Heading kind="clock">待合室</Heading>
      <DataView query={query}>
        {(state) => {
          if (!state)
            return (
              <Form
                success={copy.queued}
                action={async (data) => {
                  try {
                    await buyerApi.join(member, id, String(data.get("token")));
                    await query.refetch({ throwOnError: true });
                  } finally {
                    setChallenge((n) => n + 1);
                  }
                  return completed;
                }}
              >
                <Challenge key={challenge} purpose="queue">
                  {(token) => (
                    <>
                      <input name="token" type="hidden" value={token} />
                      <SubmitButton disabled={!token}>待合室に並ぶ</SubmitButton>
                    </>
                  )}
                </Challenge>
              </Form>
            );
          return (
            <>
              <output className="result">{queueLabels[state.state]}</output>
              {"ahead" in state && state.state === "waiting" && (
                <p>
                  前に約 {state.ahead} 人 ・ 目安 {Math.ceil(state.etaSeconds / 60)} 分
                </p>
              )}
              {state.state === "admitted" && (
                <Form
                  action={async () => {
                    await buyerApi.start(member, id);
                    sessionStorage.setItem(shoppingSlot(member, id), "1");
                    await navigate({ to: "/performances/$id/seats", params: { id } });
                    return completed;
                  }}
                >
                  <SubmitButton>席を選ぶ</SubmitButton>
                </Form>
              )}
            </>
          );
        }}
      </DataView>
    </section>
  );
}
