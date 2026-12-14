import { useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { buyerApi } from "../api/client.ts";
import { Challenge } from "../components/challenge.tsx";
import { DataView, Field, Form, Heading, Note, SubmitButton, completed } from "../components/parts.tsx";
import { copy } from "../copy/purchase.ts";

export function useMember() {
  return useQuery({ queryKey: ["member"], queryFn: ({ signal }) => buyerApi.member(signal) });
}
function Login() {
  const [email, setEmail] = useState<string | null>(null);
  const [challenge, setChallenge] = useState(0);
  const queries = useQueryClient();
  return (
    <section className="panel narrow">
      <Heading kind="member">{copy.login}</Heading>
      {email === null ? (
        <Form
          success={copy.codeSent}
          action={async (data) => {
            const address = String(data.get("email")).trim();
            try {
              await buyerApi.code(address, String(data.get("token")));
              setEmail(address);
            } finally {
              setChallenge((n) => n + 1);
            }
            return completed;
          }}
        >
          <Field label="メールアドレス" name="email" type="email" autoComplete="email" required maxLength={254} />
          <Note why="セキュリティ">{copy.codeNotice}</Note>
          <Challenge key={challenge} purpose="login">
            {(token) => (
              <>
                <input type="hidden" name="token" value={token} />
                <SubmitButton disabled={!token}>コードを送る</SubmitButton>
              </>
            )}
          </Challenge>
        </Form>
      ) : (
        <Form
          key={email}
          action={async (data) => {
            await buyerApi.login(email, String(data.get("code")));
            await queries.invalidateQueries({ queryKey: ["member"] });
            return completed;
          }}
        >
          <p>{email}</p>
          <Field
            label="6桁のログインコード"
            name="code"
            inputMode="numeric"
            pattern="[0-9]{6}"
            maxLength={6}
            autoComplete="one-time-code"
            required
          />
          <SubmitButton>{copy.login}</SubmitButton>{" "}
          <button type="button" onClick={() => setEmail(null)}>
            メールアドレスを入力し直す
          </button>
        </Form>
      )}
    </section>
  );
}
export function MemberPage({ children }: { children: (id: string) => ReactNode }) {
  const member = useMember();
  return (
    <DataView query={member}>
      {(value) => (value ? <div key={value.id}>{children(value.id)}</div> : <Login />)}
    </DataView>
  );
}
