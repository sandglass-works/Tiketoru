import { CODE_MINUTES, RESEND_SECONDS } from "../db/member-auth.ts";
import { ApiError, type ApiBindings } from "./api.ts";

type Mail = { kind: "login-code"; code: string } | { kind: "login-notice" } | { kind: "confirmation"; id: string };
type SendMail = (recipient: string, message: Mail) => void | Promise<void>;

function content(message: Mail) {
  switch (message.kind) {
    case "login-code":
      return {
        subject: "Tiketoru のログインコード",
        text: `ログインコードは ${message.code} です。${CODE_MINUTES}分以内に入力してください。ほかの人に教えないでください。`,
      };
    case "login-notice":
      return {
        subject: "Tiketoru へのログイン成功のお知らせ",
        text: "Tiketoru にログインしました。心当たりがない場合は、メールアカウントの安全を確認してください。",
      };
    case "confirmation":
      return {
        subject: "Tiketoru で購入が確定しました",
        text: "購入したチケットはログイン後に「チケット」から確認できます。",
      };
  }
}

export function mailSender(env: ApiBindings): SendMail {
  if (env.MAIL_MODE === "disabled") return () => {};
  if (env.MAIL_MODE === "send") {
    const { EMAIL, MAIL_FROM: from } = env;
    if (!EMAIL || !from) throw new ApiError("unavailable");
    return async (to, message) => {
      try {
        await EMAIL.send({ from, to, ...content(message) });
      } catch {
        // 生の例外には宛先や本文が含まれ得る。発行済みのコードの再送間隔を守る。
        throw new ApiError("unavailable", message.kind === "login-code" ? RESEND_SECONDS : undefined);
      }
    };
  }
  if (env.MAIL_MODE !== "log") throw new ApiError("unavailable");
  return (_recipient, message) => {
    // 手元でメールの代わりに受け取る。宛先やセッションは出力しない。
    if (message.kind === "login-code") console.info("ログインコード:", message.code);
    else if (message.kind === "confirmation") console.info("購入確認の通知", message.id);
    else console.info("ログイン成功の通知");
  };
}
