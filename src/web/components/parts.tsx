import { createContext, useContext, useRef, useState, type ReactNode, type ComponentProps } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { copy } from "../copy/purchase.ts";
import { messageOf } from "../api/transport.ts";
import { ModalShell, useNotice, type Notice } from "./feedback.tsx";

const icons = {
  calendar: "M4 6h16v14H4z M8 3v6m8-6v6M4 11h16",
  ticket: "M3 6h18v4a2 2 0 0 0 0 4v4H3v-4a2 2 0 0 0 0-4z M15 7v2m0 2v2m0 2v2",
  member: "M7 20v-2a5 5 0 0 1 10 0v2 M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 6v6l4 2",
  seat: "M6 4h12v9H6z M4 13h16v4H4z M6 17v4m12-4v4",
  payment: "M3 5h18v14H3z M3 10h18 M6 15h5",
};
export function Icon({ kind }: { kind: keyof typeof icons }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="24"
      height="24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinejoin="round"
      strokeLinecap="round"
    >
      <path d={icons[kind]} />
    </svg>
  );
}
export function Heading({
  kind,
  children,
  level = 1,
}: {
  kind: keyof typeof icons;
  children: ReactNode;
  level?: 1 | 2;
}) {
  const Tag = level === 1 ? "h1" : "h2";
  return (
    <Tag>
      <Icon kind={kind} />
      {children}
    </Tag>
  );
}
export function Note({
  why,
  children,
}: {
  why: "誤操作防止" | "アクセシビリティ" | "セキュリティ" | "法的";
  children: ReactNode;
}) {
  return (
    <p className="note" data-reason={why}>
      {children}
    </p>
  );
}
export function EmptyState({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}
export function ActionRow({ children }: { children: ReactNode }) {
  return <div className="actions">{children}</div>;
}
export function Field({ label, ...props }: ComponentProps<"input"> & { label: string }) {
  return (
    <label className="field">
      {label}
      <input
        {...props}
        onKeyDown={(e) => {
          if (e.key === "Enter" && e.nativeEvent.isComposing) {
            e.preventDefault();
            return;
          }
          props.onKeyDown?.(e);
        }}
      />
    </label>
  );
}

const Pending = createContext(false);
export const completed: Notice = { ok: true, message: "" };
type ActionResult = Notice;
export function Form({
  children,
  action,
  success,
  ...props
}: { children: ReactNode; action: (data: FormData) => Promise<ActionResult>; success?: string } & Pick<
  ComponentProps<"form">,
  "className" | "aria-label" | "ref"
>) {
  const lock = useRef(false);
  const composing = useRef(false);
  const [pending, setPending] = useState(false);
  const notify = useNotice();
  return (
    <form
      {...props}
      onCompositionStart={() => {
        composing.current = true;
      }}
      onCompositionEnd={() => {
        composing.current = false;
      }}
      onSubmit={(e) => {
        e.preventDefault();
        if (lock.current || composing.current) return;
        lock.current = true;
        const button = e.nativeEvent.submitter;
        const data = new FormData(e.currentTarget, button);
        setPending(true);
        void (async () => {
          try {
            const result = await action(data);
            if (result.message) notify(result);
            else if (success) notify({ ok: true, message: success });
          } catch (error) {
            notify({ ok: false, message: messageOf(error) });
          } finally {
            lock.current = false;
            setPending(false);
            if (button instanceof HTMLElement)
              requestAnimationFrame(() => {
                if (button.isConnected) button.focus();
              });
          }
        })();
      }}
    >
      <Pending.Provider value={pending}>{children}</Pending.Provider>
    </form>
  );
}
export function SubmitButton({
  children,
  disabled = false,
  ...props
}: {
  children: ReactNode;
  disabled?: boolean;
  name?: string;
  value?: string;
}) {
  const busy = useContext(Pending);
  return (
    <button {...props} className="primary" type="submit" disabled={busy || disabled} aria-busy={busy}>
      {children}
    </button>
  );
}
export function ConfirmDialog({
  title,
  confirm,
  dismiss,
  action,
}: {
  title: string;
  confirm: string;
  dismiss: () => void;
  action: () => Promise<ActionResult>;
}) {
  const guard = useRef(false);
  function close() {
    if (!guard.current) dismiss();
  }
  return (
    <ModalShell title={title} dismiss={close}>
      <Form
        action={async () => {
          guard.current = true;
          try {
            return await action();
          } finally {
            guard.current = false;
          }
        }}
      >
        <ActionRow>
          <button type="button" onClick={close}>
            戻る
          </button>
          <SubmitButton>{confirm}</SubmitButton>
        </ActionRow>
      </Form>
    </ModalShell>
  );
}
export function DataView<T>({
  query,
  children,
}: {
  query: UseQueryResult<T, Error>;
  children: (value: T) => ReactNode;
}) {
  if (query.isError)
    return (
      <div role="alert" className="panel">
        {messageOf(query.error)}{" "}
        <button type="button" onClick={() => void query.refetch()}>
          {copy.retry}
        </button>
      </div>
    );
  if (query.isPending) return <output>{copy.loading}</output>;
  return <>{children(query.data)}</>;
}
