import type { ORDER_STATUSES, QueueState, TICKET_STATUSES } from "../../domain/statuses.ts";

export const copy = {
  offline: "通信できませんでした。接続を確認してもう一度お試しください。",
  invalidResponse: "応答を確認できませんでした",
  retry: "もう一度試す",
  loading: "読み込み中",
  emptyEvents: "販売予定の公演はありません",
  emptyDates: "公開中の日程はありません",
  emptyTickets: "チケットはありません",
  emptySeats: "この区画の空席はありません",
  emptyStock: "選べる席はありません",
  held: "仮押さえしました",
  queued: "待合室に並びました",
  codeSent: "ログインコードをメールで送りました",
  codeNotice: "ログインコードをメールで送ります。",
  purchaseMail: "購入が確定すると確認メールが届きます。",
  leave: "選んだ席を取り消して移動しますか？",
  cancel: "この注文を取りやめますか？",
  missing: "ページが見つかりません",
  verifyFailed: "本人確認を読み込めませんでした",
  expired: "仮押さえの期限が過ぎました",
  login: "ログイン",
  tickets: "チケット",
  catalog: "公演一覧",
};
export const queueLabels = {
  before_sale: "販売開始待ち",
  waiting: "順番待ち",
  admitted: "購入を開始できます",
  paused: "販売一時停止中",
  sold_out: "完売",
  closed: "販売終了",
} satisfies Record<QueueState, string>;
export const orderLabels = {
  pending_payment: "決済の結果待ち",
  reconciling: "入金の照合中",
  confirmed: "購入が確定しました",
  canceled: "取りやめ済み",
  expired: "支払期限切れ",
  refund_pending: "返金手続き中",
  refunded: "返金済み",
} satisfies Record<(typeof ORDER_STATUSES)[number], string>;
export const ticketLabels = { valid: "入場可能", used: "使用済み", void: "無効" } satisfies Record<
  (typeof TICKET_STATUSES)[number],
  string
>;
