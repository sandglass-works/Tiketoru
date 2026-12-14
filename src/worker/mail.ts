import { ApiError, type ApiBindings } from "./api.ts";

type Mail = { kind: "login-code"; code: string } | { kind: "login-notice" } | { kind: "confirmation"; id: string };
type SendMail = (recipient: string, message: Mail) => void;

export function mailSender(env: ApiBindings): SendMail {
  if (env.MAIL_MODE === "disabled") return () => {};
  if (env.MAIL_MODE !== "log") throw new ApiError("unavailable");
  return (_recipient, message) => {
    // 手元でメールの代わりに受け取る。宛先やセッションは出力しない。
    if (message.kind === "login-code") console.info("ログインコード:", message.code);
    else if (message.kind === "confirmation") console.info("購入確認の通知", message.id);
    else console.info("ログイン成功の通知");
  };
}
