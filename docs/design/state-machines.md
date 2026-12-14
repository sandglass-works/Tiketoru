# 購入・仮押さえ・決済の状態遷移

決済とチケットの確定を、1本の同期処理にしない。購入者の画面は「決済を始める」までで返し、確定は決済サービスからの通知を Queues で受けて進める。
状態の更新はすべて「遷移元を条件にした更新」で行い、同じ通知や同じ操作が何度来ても結果が変わらないようにする。

## 全体の流れ

```mermaid
sequenceDiagram
  autonumber
  actor B as 購入者
  participant W as Worker（API）
  participant Q as QueueShard / QueueCoordinator
  participant S as ShopperSession
  participant I as SeatSection / StockPool
  participant P as PostgreSQL
  participant PSP as 決済サービス
  participant MQ as Queues

  B->>W: 待合室に参加（Turnstile・ログイン）
  W->>Q: 整理券を作る（score を付ける）
  loop 入場まで（間隔はサーバーが指定）
    B->>W: 状況を問い合わせる
    W->>Q: score が境界の内側か
  end
  Q-->>B: 入場トークン（短命・1回だけ）
  B->>W: 席を選んで仮押さえ（入場トークン・冪等キー）
  W->>S: 入場トークンを消費し、上限を判定
  S->>I: hold（席ごとに1件ずつ順に判定）
  I-->>B: 仮押さえ（期限 10 分）
  B->>W: 決済へ進む（冪等キー）
  W->>S: 仮押さえを 20 分まで延長
  W->>P: 注文を作る（pending_payment）・決済の試行を作る
  W->>PSP: 決済を作る（ProviderGate で枠を取る・冪等キー＝payments.id）
  PSP-->>B: カード入力・3-D セキュア
  PSP->>W: 通知（署名つき）
  W->>P: payment_events に記録（重複は保存済みの行を取得）
  W->>MQ: 確定の依頼
  MQ->>I: commit（仮押さえを sold へ）
  MQ->>P: 注文を confirmed へ・tickets を作る（1トランザクション）
  MQ->>MQ: outbox から発券の通知・メール
  B->>W: 注文の状態を問い合わせる → チケット
```

## 注文（PostgreSQL の `orders.status`）

```mermaid
stateDiagram-v2
  [*] --> pending_payment: 決済へ進む
  pending_payment --> confirmed: 決済成功 かつ commit 成功
  pending_payment --> refund_pending: 決済成功 だが commit 失敗（仮押さえが既に無い）
  pending_payment --> canceled: 購入者が取りやめ（先に決済を取り消す）
  pending_payment --> expired: 期限切れ かつ 決済を取り消せた／未決済
  pending_payment --> reconciling: 期限切れ だが 決済の結果が分からない
  reconciling --> confirmed: 照合で成功 かつ commit 成功
  reconciling --> refund_pending: 照合で成功 だが commit 失敗
  reconciling --> expired: 照合で失敗・取り消し
  confirmed --> refund_pending: 公演中止・運営による取り消し
  refund_pending --> refunded: 返金の完了
  confirmed --> [*]
  expired --> refund_pending: 閉じた後に決済成功を検証
  canceled --> refund_pending: 取り消し後に決済成功を検証
  refunded --> [*]
```

- 決済の1回の失敗（カードの拒否など）では、注文は `pending_payment` のまま。期限までは同じ注文で決済をやり直せる（決済の試行は `payments` に1行ずつ）。
- 期限で注文を閉じるときは、**先に決済サービスで決済を取り消す**。取り消せなければ（既に成功していれば）確定の流れへ回す。期限の後に成功が届いて席が宙に浮く経路を、ここで閉じる。
- `refund_pending` は返金の依頼を outbox に積み、返金が終わったら `refunded` にする。返金の冪等キーは `refunds.id`。

## 決済の試行（`payments.status`）

```mermaid
stateDiagram-v2
  [*] --> created: 決済サービスに作成
  created --> requires_action: 3-D セキュアなど
  requires_action --> processing
  created --> processing
  processing --> succeeded
  processing --> failed
  requires_action --> failed
  created --> canceled: 注文の期限・取りやめ
  requires_action --> canceled
  processing --> unknown: 通知が来ない・問い合わせが失敗
  unknown --> succeeded: 照合
  unknown --> failed: 照合
  succeeded --> [*]
  failed --> [*]
  canceled --> [*]
```

`payments` の状態は、決済サービスの通知と照合の結果だけで動かす。画面からの「成功しました」は信じない（リダイレクトの戻り先は、状態の問い合わせへ誘導するだけ）。

## 席（`SeatSection` の中）

```mermaid
stateDiagram-v2
  [*] --> available
  available --> held: hold（他の仮押さえが無いときだけ）
  held --> available: release（取りやめ）／期限切れ（アラーム・読むたびの判定）
  held --> held: extend（決済へ進んだ。同じ hold_id のときだけ）
  held --> sold: commit（同じ hold_id かつ期限内のときだけ）
  sold --> available: void（返金の確定後。運営の操作）
```

自由席（`StockPool`）は席の代わりに枚数で同じ遷移を持つ（`capacity = 空き + held + sold` を常に保つ）。

## 待合室の整理券

```mermaid
stateDiagram-v2
  [*] --> waiting: 参加（1アカウント1枠）
  waiting --> admitted: score が境界の内側に入った（入場トークンを発行）
  admitted --> consumed: 入場トークンで購入を始めた
  admitted --> expired: 入場トークンを期限内に使わなかった
  consumed --> [*]
  expired --> [*]
```

購入中の人（`consumed`）は、注文の確定・取りやめ・一定時間の無操作で枠を返す。返った枠のぶん、`QueueCoordinator` が次の人を入れる（[waiting-room.md](waiting-room.md)）。

## 確定の手順

確定は Queues の消費者が行う。途中で落ちても、同じメッセージの再配送で最後まで進むように、各段を冪等にする。

```mermaid
sequenceDiagram
  autonumber
  participant MQ as Queues の消費者
  participant P as PostgreSQL
  participant I as SeatSection / StockPool
  MQ->>P: 注文を読む（確定済みなら枠返却と未配送の通知から再開）
  MQ->>I: ShopperSession 経由で commit(hold_id)
  alt commit 成功（初回・2回目とも同じ結果）
    MQ->>P: BEGIN
    MQ->>P: orders を pending_payment／reconciling → confirmed（条件付き）
    MQ->>P: tickets を作る（部分一意制約）
    MQ->>P: ticket_types.sold・account_purchases を条件付きで増やす
    MQ->>P: outbox に発券の通知とメールを積む
    MQ->>P: COMMIT
  else commit 失敗（期限切れの後に他の人が押さえた）
    MQ->>P: orders を refund_pending へ・outbox に返金を積む
  end
```

- 注文が確定したら、その仮押さえに対応する入場枠を返す。確定後・枠返却前の中断は、決済通知の再配送で返却から再開する。
- `commit` の後に PostgreSQL への書き込みが失敗しても、席は `sold` のまま。メッセージの再配送で同じ `commit`（成功が返る）から書き込みをやり直す。再試行を使い切ったメッセージは DLQ に移り、監視が拾って人が見る。
- PostgreSQL の制約が `commit` 済みの確定を拒んだら、Durable Object の判定に不具合がある。注文を返金へ回し、監査ログに残し、照合の定期処理で差分を記録する。運営スタッフは販売と確定を止めて PostgreSQL に合わせて復元する。

発券通知と購入確認メールは別々の outbox 行を持つ。消費者は購入者の `ShopperSession` に outbox 行の ID 付きで発券を通知し、その注文を監査ログに残す。メールは送信口へ outbox 行の ID と一緒に渡す。どちらも配信が終わった行に `sent_at` を記録する。取り消しや期限切れの後に確認した入金は、返金の依頼として保存する。

## 毎分の照合と返金

- `scheduled` は決済 Queue に `{"operation":"reconcile"}` を送る。手で1回流すときも、対象環境の決済 Queue へ送信権限を持つ運用の呼び出し元から同じ JSON を1件送る。受付後、消費者が注文・未送信 outbox・指定席のある日程をそれぞれ ID 順に25件ずつ読み、次ページと各件の処理を Queue に渡す。手動実行と定期実行が重なっても同じ状態から再開できる。
- 期限まで2分以内の注文は決済サービスに状態を問い合わせる。期限を迎えたら `reconciling` で新しい試行を止め、取り消しを依頼する。応答が失われたら次回は照会から再開する。決済が見つからないという応答だけでは閉じない。模擬決済では金額付きの取り消しを作成前にも記録でき、同じ試行の後着の作成で課金されない。全試行の未決済が確定したら `expired`（会員の取りやめなら `canceled`）にして仮押さえと入場枠を返す。
- 成功は通知と同じ Queue の確定処理へ渡す。在庫を確定できなければ、outbox 消費者が `refunds.id` をキーに全額を返金する。返金の応答を失ったら同じ決済・返金 ID で金額を照会する。完了した返金と outbox の配信済みを同時に記録し、注文が返金待ちなら必要な返金が完了した時点で注文を `refunded`、その明細のチケットをすべて `void` にする。過去の入場記録は保持し、同じ読取の再送には最初の結果を返す。発券済み注文への追加入金だけを返した場合はチケットを保つ。
- 指定席は DO と DB の両方を再読し、同じ席・仮押さえで差が続いたら `seat_inventory_mismatch` に日程と件数（DO のみ・チケットのみ・対応違い）を記録する。復元は販売と確定を止めた日程で行う。

## 際どい場面

| 場面 | 起きること | 扱い |
| --- | --- | --- |
| 「仮押さえ」を連打・複数のタブ | 同じ人の依頼が並ぶ | `ShopperSession` が本人の依頼を1件ずつ順に処理し、冪等キーで同じ応答を返す |
| 2人が同じ席を同時に押さえる | 同じ `SeatSection` に2件届く | 先に届いた1件だけが `held`。後の1件は「その席は押さえられた」と最新の空席を返す |
| 決済成功の通知が2回届く | 同じ `provider_event_id` | `payment_events` の一意制約で同じ行を使う。DB 保存後に Queue 投入が失敗していれば再送で復旧し、確定済みの再配送では発券・加算しない |
| 確定の途中で消費者が落ちる | `commit` 済みで PostgreSQL は未更新 | 再配送で `commit`（冪等）から続ける |
| 決済の期限の直前に成功する | 期限切れのアラームと `commit` が競る | `SeatSection` の中で順に決まる。`commit` が先なら確定、期限切れが先なら返金 |
| 期限で閉じた後に成功が届く | 先に取り消しを試みるので通常は起きない | 取り消しが間に合わなかったら `refund_pending` |
| 決済サービスが通知を送れない・結果が分からない | 注文が `pending_payment` のまま期限を過ぎる | 照合の定期処理（毎分）が決済サービスに問い合わせて `reconciling` から決着させる |
| PostgreSQL が落ちている間に通知が届く | 記録できない | 通知に 5xx を返し、決済サービスの再送に任せる。受けた後の失敗は Queues の再試行と DLQ |
| 決済の作成が決済サービスの流量の上限に当たる | 作成が 429 で断られる | `ProviderGate` で枠を取ってから呼ぶので通常は当たらない。枠が無ければ 503 と `Retry-After` を返し、仮押さえはそのまま（画面は「決済の準備中」で待って送り直す） |
