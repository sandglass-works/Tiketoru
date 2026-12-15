import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { cdp } from "vitest/browser";
import { FeedbackProvider, ModalShell, noticeDuration } from "./feedback.tsx";
import { Field, Form, SubmitButton } from "./parts.tsx";

it("成功通知の表示時間は文字数に応じて4秒から20秒まで", () => {
  expect([noticeDuration(""), noticeDuration("入🎟場"), noticeDuration("あ".repeat(100))]).toEqual([4000, 4750, 20000]);
});
it("必須欄を直してから送信でき、連打しても1回で、通信失敗後も入力が残る", async () => {
  let fail = () => {};
  const submit = vi.fn(
    () =>
      new Promise<never>((_resolve, reject) => {
        fail = () => reject(new TypeError("通信失敗"));
      }),
  );
  const screen = await render(
    <FeedbackProvider>
      <Form action={submit}>
        <Field name="data" label="入力" required />
        <SubmitButton>送信</SubmitButton>
      </Form>
    </FeedbackProvider>,
  );
  const button = screen.getByRole("button", { name: "送信" });
  await button.click();
  expect(submit).not.toHaveBeenCalled();
  await screen.getByLabelText("入力").fill("手元の入力");
  const form = button.element().closest("form");
  form?.requestSubmit();
  form?.requestSubmit();
  expect(submit).toHaveBeenCalledTimes(1);
  fail();
  await expect.element(screen.getByRole("alert")).toBeVisible();
  await expect.element(screen.getByLabelText("入力")).toHaveValue("手元の入力");
  await screen.getByRole("button", { name: "通知を閉じる" }).click();
  await expect.element(button).toBeEnabled();
});
it("モーダルの失敗通知をキーボードでも閉じられ、ダイアログを維持する", async () => {
  const screen = await render(
    <FeedbackProvider>
      <ModalShell title="確認" dismiss={() => {}}>
        <Form action={async () => ({ ok: false, message: "処理を完了できませんでした" })}>
          <SubmitButton>実行</SubmitButton>
        </Form>
      </ModalShell>
    </FeedbackProvider>,
  );
  const dialog = screen.getByRole("dialog", { name: "確認" });
  await dialog.getByRole("button", { name: "実行" }).click();
  await dialog.getByRole("button", { name: "通知を閉じる" }).click();
  await expect.element(dialog).toBeVisible();
  expect(dialog.getByRole("alert").query()).toBeNull();
});
it("日本語変換の確定の Enter で送信しない", async () => {
  const submit = vi.fn(async () => ({ ok: true, message: "送信済み" }));
  const screen = await render(
    <Form action={submit}>
      <Field label="入力" name="text" />
      <SubmitButton>送信</SubmitButton>
    </Form>,
  );
  await screen.getByLabelText("入力").click();
  await cdp().send("Input.imeSetComposition", { text: "公演", selectionStart: 2, selectionEnd: 2 });
  await cdp().send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
  });
  await cdp().send("Input.insertText", { text: "公演" });
  await cdp().send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  expect(submit).not.toHaveBeenCalled();
  await expect.element(screen.getByLabelText("入力")).toHaveValue("公演");
});
