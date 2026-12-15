# API の設計

画面（SPA）と同じオリジンの `/api` に置く JSON の API。Worker が受け、ルーティングは Hono、入力の検査は zod で行う。

## 共通の決まり

| 項目 | 決定 |
| --- | --- |
| 認証 | ログインのセッションは HttpOnly・Secure・SameSite=Lax の Cookie。整理券と入場トークンも Cookie（[waiting-room.md](waiting-room.md)） |
| CSRF | 状態を変える要求は `Content-Type: application/json` に限り、`Origin` が自分のオリジンでなければ 403 |
| 冪等キー | 何かを作る POST（仮押さえ・注文・決済の試行）は `Idempotency-Key` ヘッダ（UUID）が必須。同じキーの送り直しには最初の応答をそのまま返し、同じキーで中身が違えば 422 |
| エラー | `application/problem+json`（RFC 9457）。`type`・`title`・`status` に加え、画面が分岐に使う `code` を持つ |
| 混雑 | 流量の上限は 429、混雑・一時停止は 503。どちらも `Retry-After` を付け、画面はゆらぎを足して待ってから送り直す |
| キャッシュ | 公演の情報など誰に返しても同じものは `Cache-Control: public, s-maxage=…` で拠点にキャッシュする。本人の情報は `private, no-store` |
| 版 | 当面は版を URL に入れない。外部から呼ばれるようになったら、壊す変更は新しいパスに出す |

## エンドポイント

### ログイン

| メソッドとパス | 内容 |
| --- | --- |
| `POST /api/auth/login-codes` | `{ email, turnstileToken }` → 202。ワンタイムコードをメールで送る（手元はログへ） |
| `POST /api/auth/sessions` | `{ email, code }` → 204。セッションの Cookie を発行 |
| `DELETE /api/auth/sessions/current` | 204。ログアウト |
| `GET /api/me` | 本人の情報 |

初回はコードを確認できた時点で会員を作る。コードは6桁、10分で失効し、照合は5回まで。同一宛先への発行は60秒に1回で、再送を抑止した場合も202を返す。
本番でコードの配信を受け付けてもらえなかった場合は503と `Retry-After: 60` を返す。応答が途切れてもメールが届くことがあるため、発行済みのコードと再送間隔を維持し、次の発行で前のコードを失効させる。ログイン成功通知に失敗しても、確定したセッションと204は維持する。

セッションは発行から固定8時間。本人照会はセッションから得た会員の `id` と `email` を返し、ログアウトはその端末のセッションを失効させる。認証と本人情報の応答は `private, no-store`。認証済み API の上限は会員ごとに拠点あたり60回/60秒。

状態変更では `Origin` の欠落・不一致は403、JSON 以外のメディア型は415。ログアウトは JSON の Content-Type を付け、本文は省略できる。
ログイン前の2つの POST は冪等キーの対象外。認証済みの作成 POST は、DB の更新には `memberCreate`、在庫などの外部 RPC には `memberRpc` を使う。会員、UUID、対象、入力が同じなら最初に確定した応答を返す。DB の更新には渡されたトランザクションを使い、外部 RPC はキーの受付を保存して DB 接続を返し、呼び先でも同じキーを使う。応答の保存前に中断した場合は、呼び先から最初の結果を取り直す。

### 公演（キャッシュする）

| メソッドとパス | 内容 |
| --- | --- |
| `GET /api/events` | 公演の一覧 |
| `GET /api/events/{eventId}` | 公演と、その日程の一覧 |
| `GET /api/performances/{performanceId}` | 日程・会場・席種・価格・販売の状態 |

公演の3つの GET は、公開日程がある公演とその公開日程を返す。下書きだけの公演や下書きの日程を ID で指定すると 404。成功時は `Cache-Control: public, max-age=0, s-maxage=30` とし、販売状態の表示を共有キャッシュに30秒まで保持する。

### 待合室

| メソッドとパス | 内容 |
| --- | --- |
| `POST /api/performances/{performanceId}/queue` | `{ turnstileToken }` → 201。整理券を発行（既に持っていれば同じものを返す） |
| `GET /api/performances/{performanceId}/queue` | 状況を返す。入場したら入場トークンの Cookie を発行する |

```json
{ "state": "waiting", "ahead": 12480, "etaSeconds": 62, "pollAfterMs": 28000 }
```

`state` は `before_sale`（受付中・開始前）・`waiting`・`admitted`・`paused`・`sold_out`・`closed`。

参加 POST は会員のログイン Cookie と UUID の `Idempotency-Key` を受け付ける。整理券を再発行しても順番は変わらない。期限切れや購入終了後に再参加すると、新しい整理券で並び直す。
待機中の GET は整理券とログイン Cookie を照合する。入場 Cookie の発行時に、サーバー側でもセッションの失効を確認する。集計の写しが10秒を超えて古い間は 503 と `Retry-After` を返す。

### 購入（入場トークンが要る）

| メソッドとパス | 内容 |
| --- | --- |
| `POST /api/performances/{performanceId}/shopping` | 入場トークンを消費し、購入中の状態を始める → 201 `{ expiresAt }` |
| `GET /api/performances/{performanceId}/sections` | 区画ごとの残りの目安 |
| `GET /api/performances/{performanceId}/sections/{sectionId}/seats` | 区画の空席（1 秒の写し） |
| `POST /api/performances/{performanceId}/holds` | 仮押さえ。指定席は `{ seats: [seatId…] }`、自由席は `{ ticketTypeId, quantity }` |
| `DELETE /api/holds/{holdId}` | 仮押さえを手放す → 204 |

待合室の GET が `admitted` と入場 Cookie を返したら、`…/shopping` に `{}` と `Idempotency-Key` を送る。入場トークンは発行から5分以内に1回消費でき、購入中の状態は10分間の無操作で切れる。一時停止中も購入中の会員は続けられる。

`GET …/sections` は指定席の `sections: [{ sectionId, available }]` と自由席の `general: [{ ticketTypeId, available }]` を返す。`GET …/seats` の `availableSeats` は座席 ID の配列。区画には表示用の `name`・`sortOrder`、座席応答には表示順の `seats: [{ seatId, name, priceYen }]` を含む。入場を確認した後、会員情報を含まない空席の写しを拠点で1秒共有する。

仮押さえは選択した全席または希望枚数を確保できたときに201を返す。期限は確保から10分。自由席の明細は1枚ごとに席種と単価を持つ。解放と後続の注文には返された `holdId` をそのまま使う。

仮押さえの応答:

```json
{
  "holdId": "日程UUID.仮押さえUUID",
  "expiresAt": "2027-01-15T10:10:00Z",
  "items": [{ "seatId": "…", "ticketTypeId": "…", "priceYen": 9800 }],
  "totalYen": 9800
}
```

席が取られていたとき（409）:

```json
{
  "type": "/problems/seat-taken",
  "title": "選んだ席は先に押さえられました",
  "status": 409,
  "code": "seat_taken",
  "unavailableSeats": ["…"],
  "availableSeats": ["…"]
}
```

ほかの `code`: `limit_exceeded`（1アカウントの上限・422）、`not_admitted`（入場トークンが無い・期限切れ・401）、`sold_out`（409）、`sale_paused`（503）。

### 注文と決済

| メソッドとパス | 内容 |
| --- | --- |
| `POST /api/orders` | `{ holdId }` → 201。注文を `pending_payment` で作り、仮押さえを延ばし、決済を始める。決済サービスの画面に渡す値を返す |
| `GET /api/orders/{orderId}` | 注文の状態と `canRetryPayment`。決済の後、画面はこれを問い合わせて結果を待つ |
| `POST /api/orders/{orderId}/payments` | 決済のやり直し（期限内だけ） |
| `POST /api/orders/{orderId}/cancel` | 取りやめ → 202。先に決済を取り消してから仮押さえを手放す |
| `POST /api/webhooks/payments/{provider}` | 決済サービスからの通知。署名を確かめ、`payment_events` に記録して Queues に渡し、2xx を返す。記録できなければ 5xx（相手の再送に任せる） |

Stripe Checkout からは注文画面 `/orders/{orderId}` に戻る。画面は `GET /api/orders/{orderId}` を問い合わせ、サーバーで確認できた注文状態を表示する。

### チケットと入場

| メソッドとパス | 内容 |
| --- | --- |
| `GET /api/me/tickets` | 本人のチケットの一覧 |
| `GET /api/tickets/{ticketId}` | QR コードの中身（署名つき）を含むチケット |
| `GET /api/gate/keys` | 入場口が QR の署名を確かめるための公開鍵（鍵の ID つき） |
| `POST /api/gate/scans` | 入場口が使用済みのチケットをまとめて送る（入場口の端末の認証が要る） |

一覧は `{ tickets: [...] }` で、各要素に `ticketId`・`performanceId`・`ticketTypeId`・`seatId`（自由席は null）・`status` を含む。表示・注文との対応に `eventName`・`startsAt`・`sectionName`・`seatName`・`orderId` を返す。本人の詳細には `qr` が加わる。値は `valid` なら署名済みの文字列、`used`・`void` なら null。他の会員のチケットは404。

端末は `GET /api/gate/keys` の公開 JWK セットを保存し、読取時に署名・用途・担当日程と端末内の使用済み記録を照合する。同期時は同一オリジンの JSON POST に `Authorization: Bearer <端末UUID>.<資格情報>` を付ける。サーバーが資格情報から端末と日程を特定する。

送信する JSON は `{ scans: [{ scanId, scannedAt, qr }, ...] }`。1回に1〜32件、`scanId` は読取ごとの UUID、`scannedAt` は UTC ミリ秒の ISO 8601 形式。応答は入力順の `{ results: [{ scanId, result }, ...] }`。通信が途切れたら同じ内容で再送する。

| `result` | 集約した結果 |
| --- | --- |
| `accepted` | 有効なチケットを使用済みにした |
| `duplicate` | 別の読取が既にこのチケットを使用済みにした |
| `void` | 返金で無効になっている |
| `invalid` | 署名・日程・チケットを確認できなかった |
| `conflict` | 同じ端末が同じ読取 ID で別の内容を送った |

`gate_scans` は端末 ID と読取 ID を組にして結果を保存する。同じ内容の再送には最初の結果を返す。複数の端末が同じ QR を読んだときは DB が使用済みにした順で決まる。端末の時計は読取記録に使う。

### 運営

運営スタッフは同一オリジンから JSON を送る。すべての POST に UUID の `Idempotency-Key` が必要。同じスタッフ・キー・対象・入力の再送には最初の成功応答を返し、同じキーで対象や入力が違えば422。応答は `private, no-store`。

| メソッドとパス | 権限 | 入力と成功応答 |
| --- | --- | --- |
| `POST /api/staff/events` | `registerPerformance` | `{ name }` → 201 `{ eventId }` |
| `POST /api/staff/events/{eventId}/performances` | `registerPerformance` | 下の日程と席種を一括登録 → 201 `{ performanceId, ticketTypeIds }`（席種 ID は入力順） |
| `GET /api/staff/performances/{performanceId}/inventory` | `readInventory` | 200 で[在庫と処理中の件数](../ops.md#在庫を突き合わせる)を返す。日程がない場合や下書きは404 |
| `POST /api/staff/performances/{performanceId}/restore` | `restoreInventory` | `{ revision }`（点検時の販売操作の版）→ 指定席の全区画を写し直して204 |
| `POST /api/staff/performances/{performanceId}/pause` | `pauseSales` | `{ reason }` → 204。理由は `incident`（障害）または `performance_canceled`（公演中止） |
| `POST /api/staff/performances/{performanceId}/resume` | `resumeSales` | `{}` → 204 |
| `POST /api/staff/orders/{orderId}/refund` | `refundOrder` | `{ reason }` → 202 `{ refundId }`。理由は `performance_canceled`、`purchase_canceled`（購入取り消し）、`payment_error`（決済の問題）のいずれか |

日程には `venue`（会場名）、`startsAt`（開演）、`saleStartsAt`、`saleEndsAt`（オフセット付き日時）、正の整数の `perAccountLimit`、`admissionPerSecond`、`maxActiveShoppers`、`ticketTypes` を渡す。販売開始は販売終了より前、販売終了は開演以前で、登録時点に販売期間が残っていること。各席種は `{ kind, priceYen, capacity }`。指定席（`reserved`）は席数から区画と座席を生成し、自由席（`general`）は定員を登録する。公演名と会場名は各200文字、日程あたり100席種・合計10万席まで。金額は0円以上の整数で、購入上限までの決済額が DB の整数に収まること。

販売期間中の停止・再開は、全区画に反映してから204を返す。停止中も待合室に並べる。新しい入場と未消費の入場トークンでの購入開始を止め、すでに購入中の会員は決済・発券まで進める。状態に合わない操作や未反映の逆操作は409。反映の途中で503を受けたら同じキーで再送する。

指定席の復元は停止・再開と同じ待合室で直列に実行する。停止が反映されていない、版が違う、または購入や確定に関わる処理が残る場合は409。受付時の `restore_requested` は依頼を記録する。中断したら停止を保ったまま同じ入力・キーでやり直し、成功後も在庫を再確認する。再開の前には[運用の手順書](../ops.md#販売を再開する)に従い自由席も確認する。

返金は発券に使った決済の全額を対象にする。受付時に注文が `confirmed` なら `refund_pending` にし、別キーの二重依頼は409。返金完了後は `refunded`、チケットは `void` となり、販売数・購入枚数を戻す。在庫の区画にも同じ仮押さえ ID で解放を配信する。受付済みの入場記録は保持する。運営の各変更操作は受付と同じトランザクションで `audit_logs` にスタッフ ID・操作・対象 ID・理由を追記する。

#### 運営スタッフの認証

公開環境では Access で `/api/staff/*` を保護する。Worker に発行元の HTTPS オリジン `STAFF_ACCESS_ISSUER`、対象アプリの `STAFF_ACCESS_AUDIENCE`、スタッフの権限表 `STAFF_GRANTS` を設定する。権限表は署名済みの `sub`（スタッフ UUID）をキー、上表の権限名の配列を値とする JSON。Worker は `Cf-Access-Jwt-Assertion` の署名、発行元、対象、期限、用途と本人を検証する。認証情報の欠落・不正は401、登録外の本人や操作権限不足は403。必須設定を欠いた環境では運営操作を受け付けない。[Access の JWT 検証](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)

開発・テストでは32バイトの乱数を base64url にしたトークンとスタッフ UUID を用意する。手元用の Worker secret `STAFF_LOCAL_AUTH` には `{ "staffId": "スタッフUUID", "hash": "トークン文字列の SHA-256（小文字の16進表記）" }`、`STAFF_GRANTS` にはその UUID の権限を設定する。要求に `Authorization: Bearer <トークン>`、同一オリジンの `Origin`、`Content-Type: application/json`、`Idempotency-Key` を付ける。
