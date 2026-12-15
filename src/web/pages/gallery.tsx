import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import {
  DataView,
  Icon,
  ActionRow,
  ConfirmDialog,
  EmptyState,
  Field,
  Form,
  Heading,
  Note,
  SubmitButton,
  completed,
} from "../components/parts.tsx";
import { copy } from "../copy/purchase.ts";
export function Gallery() {
  const [open, setOpen] = useState(false);
  const preview = useQuery({ queryKey: ["parts-preview"], queryFn: async () => copy.emptyTickets });
  return (
    <section className="panel narrow">
      <Heading kind="ticket">部品の見本</Heading>
      <DataView query={preview}>
        {(empty) => (
          <EmptyState>
            <Icon kind="ticket" />
            {empty}
          </EmptyState>
        )}
      </DataView>
      <Note why="セキュリティ">{copy.codeNotice}</Note>
      <Form action={async () => ({ ok: true, message: copy.held })}>
        <Field label="入力欄" name="example" />
        <ActionRow>
          <SubmitButton disabled>送信不可</SubmitButton>
          <SubmitButton>成功の通知</SubmitButton>
        </ActionRow>
      </Form>
      <button type="button" onClick={() => setOpen(true)}>
        確認を開く
      </button>
      {open && (
        <ConfirmDialog
          title={copy.cancel}
          confirm="失敗の通知"
          dismiss={() => setOpen(false)}
          action={async () => ({ ...completed, ok: false, message: copy.offline })}
        />
      )}
    </section>
  );
}
