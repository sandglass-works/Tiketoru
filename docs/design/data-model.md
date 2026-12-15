# データモデル

データは2か所に置く。役割が違うので、同じ事実を両方の正本にしない。

| 置き場 | 持つもの | 理由 |
| --- | --- | --- |
| PostgreSQL | 会員・公演・席種・注文・決済・チケット・監査ログ。**売れた事実と金額の正本** | 公演をまたぐ集計・会計・照合に、トランザクションと制約と SQL が要る |
| Durable Objects（SQLite） | 待合室の整理券・購入中の人・仮押さえ。**先着の判定** | 取り合いを1か所で順に捌き、PostgreSQL に競合を持ち込まない。仮押さえは数分で消える一時的な状態 |

仮押さえの状態が失われても、売れた事実は失われない。Durable Objects の状態は、PostgreSQL の売れた席と、期限で消える仮押さえから作り直せる。

## 守る不変条件

二重販売を「1か所の仕組み」に頼らない。先着の判定（Durable Objects）で止め、正本の制約（PostgreSQL）で最後に止め、照合で両者のずれを見つける。

| # | 不変条件 | 先に止める | 最後に止める | ずれを見つける |
| --- | --- | --- | --- | --- |
| I1 | 同じ公演の同じ席に、有効なチケットは1枚まで | `SeatSection` が席ごとに1件ずつ順に判定 | `tickets` の部分一意制約 | 照合の定期処理（DO の売れた席と `tickets` を突き合わせる） |
| I2 | 自由席は席種の枚数を超えて売らない | `StockPool` の残数 | `ticket_types` の条件付き更新と CHECK | 同上 |
| I3 | 1アカウントは1公演の上限枚数まで | `ShopperSession` が本人の仮押さえを数える | `account_purchases` の条件付き更新 | — |
| I4 | 1回の購入で二重に請求しない | 決済サービスへ冪等キー（`payments.id`）を渡す | `payments.idempotency_key`・`payment_events` の一意制約 | 決済サービスとの照合 |
| I5 | 支払われた注文は、チケットになるか返金されるかのどちらかになる（宙に浮かない） | 状態遷移の条件付き更新と outbox | — | 期限を過ぎた注文の照合（決済サービスへ問い合わせる） |
| I6 | 仮押さえは期限が来たら必ず解放される | Durable Object のアラーム | 読むたびに期限を見る（アラームが遅れても売れ残らない） | — |

## PostgreSQL

```mermaid
erDiagram
  users ||--o{ orders : "注文する"
  users ||--o{ tickets : "持つ"
  users ||--o{ account_purchases : "公演ごとの購入枚数"
  events ||--o{ performances : "公演"
  venues ||--o{ venue_sections : "区画"
  venue_sections ||--o{ seats : "席"
  venues ||--o{ performances : "会場"
  performances ||--o{ ticket_types : "席種"
  performances ||--o{ performance_seats : "売る席"
  seats ||--o{ performance_seats : ""
  ticket_types ||--o{ performance_seats : "価格帯"
  performances ||--o{ orders : ""
  orders ||--|{ order_items : "明細"
  ticket_types ||--o{ order_items : ""
  orders ||--o{ payments : "決済"
  payments ||--o{ refunds : "返金"
  order_items ||--o| tickets : "確定したら1枚"

  users {
    uuid id PK
    citext email UK
    timestamptz created_at
  }
  performances {
    uuid id PK
    uuid event_id FK
    uuid venue_id FK
    timestamptz starts_at
    timestamptz sale_starts_at
    timestamptz sale_ends_at
    text status "draft|scheduled|on_sale|paused|closed"
    int per_account_limit
    int admission_per_second
    int max_active_shoppers
  }
  ticket_types {
    uuid id PK
    uuid performance_id FK
    text kind "reserved|general"
    int price_yen
    int quota "自由席だけ"
    int sold "自由席だけ"
  }
  performance_seats {
    uuid performance_id PK
    uuid seat_id PK
    uuid ticket_type_id FK
  }
  orders {
    uuid id PK
    uuid user_id FK
    uuid performance_id FK
    text hold_id UK
    text status
    int total_yen
    timestamptz expires_at
    int version
  }
  order_items {
    uuid id PK
    uuid order_id FK
    uuid ticket_type_id FK
    uuid seat_id "指定席だけ"
    int price_yen
  }
  payments {
    uuid id PK
    uuid order_id FK
    text provider
    text provider_payment_id UK
    text idempotency_key UK
    text status
    int amount_yen
  }
  tickets {
    uuid id PK
    uuid order_item_id UK
    uuid performance_id
    uuid seat_id "指定席だけ"
    uuid user_id FK
    text status "valid|used|void"
  }
  account_purchases {
    uuid user_id PK
    uuid performance_id PK
    int quantity
  }
```

ER 図に載せていない表: `events`・`venues`・`venue_sections`・`seats`（名前と並びだけ）、`refunds`、`payment_events`（決済サービスから届いた通知の生の記録）、`idempotency_keys`（会員 API の冪等キー）、`staff_operation_requests`（運営スタッフ別の冪等応答と配信 ID）、`outbox`（後続の処理へ渡す出口）、`audit_logs`（追記だけの監査ログ）、ログイン用の `login_challenges`・`sessions`。

### 制約で守ること

| 表 | 制約 | 守るもの |
| --- | --- | --- |
| `tickets` | `UNIQUE (performance_id, seat_id) WHERE seat_id IS NOT NULL AND status <> 'void'` | I1。DO の判定に不具合があっても、同じ席の2枚目は確定できない |
| `ticket_types` | `CHECK (kind = 'reserved' OR sold <= quota)`。確定は `UPDATE … SET sold = sold + $n WHERE id = $1 AND sold + $n <= quota` | I2 |
| `account_purchases` | `INSERT … ON CONFLICT DO UPDATE SET quantity = account_purchases.quantity + EXCLUDED.quantity WHERE account_purchases.quantity + EXCLUDED.quantity <= $limit` | I3。行が返らなければ上限を超えている |
| `orders` | `UNIQUE (hold_id)`。状態の更新は `WHERE id = $1 AND status = <遷移元>` の条件付き | 同じ仮押さえから注文を2つ作らない。遷移の取り違えを起こさない |
| `payments` | `UNIQUE (idempotency_key)`・`UNIQUE (provider_payment_id)` | I4 |
| `payment_events` | `UNIQUE (provider, provider_event_id)` | 同じ通知が何度届いても1回だけ処理する |
| `idempotency_keys` | `PRIMARY KEY (user_id, key)` と要求の中身のハッシュ | 送り直しに同じ応答を返す。同じキーで中身が違えば 422 |
| `audit_logs` | アプリのロールから `UPDATE`・`DELETE` の権限を外す | 後から書き換えられない |

- 金額は円の整数（`int`）。小数を使わない。
- 時刻は `timestamptz` で UTC に持ち、画面で日本時間に直す。
- 状態は `text` と `CHECK (status IN (…))` で持つ。許す値の一覧はコードの1か所から作る。
- 確定の処理（注文を支払い済みにし、`tickets` を作り、`ticket_types.sold` と `account_purchases` を増やす）は1つのトランザクションで行う。どれかが失敗したら全部戻し、注文を返金待ちへ回す（[state-machines.md](state-machines.md)）。

## Durable Objects

どれも SQLite の保存を使う。1つの Durable Object の中の処理は1件ずつ順に進むので、中ではロックを持たない。

ただし、順に進むのは「保存の読み書きの間」だけで、外への I/O（他の Durable Object や外部の呼び出し）を待つ間は、同じ Durable Object に届いた別の要求が割り込む。そこで次を決まりにする。

- 取り合いの判定（空きを読んで `held` に書く）は、外への I/O を挟まずに1回の `transactionSync` の中で終える。`SeatSection`・`StockPool`・`QueueShard` の判定はこの形にする。
- 外を呼ぶ Durable Object（`ShopperSession` が在庫の DO を呼ぶ）は、自分の中で依頼を1本の列に並べ、前の依頼が終わってから次を始める。本人の依頼だけなので数は少なく、並べても遅くならない。
- Durable Object から PostgreSQL へはつながない（接続を持ち続けて Hyperdrive の接続を使い切るのを避ける）。DB に要る値は Worker が読んで渡す。

| クラス | 1つが受け持つ範囲 | 持つ表 | 主な操作 |
| --- | --- | --- | --- |
| `QueueCoordinator` | 公演1つ | 販売の状態（予定・販売中・一時停止・終了）、入場の境界（frontier）、各区画の人数の集計、購入中の人数 | 境界を進める（アラームで毎秒）、販売の一時停止 |
| `QueueShard` | 公演1つの待合室の一区画（公演あたり 16〜64） | `entries(ticket_id, user_id, score, joined_at, admitted_at)` | 参加、状況の問い合わせ、入場トークンの発行 |
| `ShopperSession` | 公演1つ×会員1人 | 入場トークンの使用済み、本人の仮押さえ、確定済みの枚数 | 入場トークンの消費、仮押さえの依頼（上限の判定）、本人の操作の直列化（二重押し・複数タブ） |
| `SeatSection` | 公演1つの指定席の一区画（2,000 席まで） | `seats(seat_id, status, hold_id, expires_at)`・`holds(hold_id, user_id, seat_ids, expires_at, state)` | 席の仮押さえ・解放・延長・売れたことの記録、空席の一覧 |
| `StockPool` | 公演1つの自由席の席種×分割（席種あたり 1〜16） | `pool(capacity, held, sold)`・`holds(hold_id, user_id, qty, expires_at, state)` | 枚数の仮押さえ・解放・延長・売れたことの記録 |
| `ProviderGate` | 決済サービス1つ | トークンバケット（毎秒の上限・同時の上限） | 決済サービスの API を呼ぶ前に枠を取る（上限を超えて 429 を受けないように均す） |

- 初期割り当ては `src/domain/inventory-layout.ts` で決める。指定席は日程・会場区画ごとに、その日程で販売する席を表示順・座席 ID 順に並べ、2,000席ずつに分ける。自由席は席種の定員を2,000枚あたり1分割（最小1・最大16）の目安で均等に分け、余りを先頭から1枚ずつ配る。どちらも分割番号は0から始まる。
- 自由席は1つの残数に全員が集まるので、枚数を K 個の `StockPool` に分けて持つ（分割カウンタ）。依頼は乱択で1つに送り、足りなければ次へ回す。残りが少なくなったら、分割を1つへ寄せ直す。
  - 振り分けの入口は `holdStock`。仮押さえ ID から開始分割を決め、同じ順に試す。不足の記録には最初の期限を残し、応答を受け取れなかった分割は次回も同じ ID で試す。成功時の分割番号を使って延長・確定・解放・無効化を行う。販売中は初期の分割と定員を固定する。
  - どの分割も希望枚数に足りないときだけ、空きを分割 0 に集める。移動元は移送 ID ごとに一度だけ容量を減らし、払い出しの累計を返す。分割 0 は移動元ごとの受領済み累計との差を加える。減算後に中断しても、同じ依頼の再送または次の寄せ直しで未着分を回収できる。
- 指定席の照合には区画の `sold()` と DB の販売済み一覧を使う。日程全体を復元するときは、先に販売を止め、進行中の確定を終了させてから [運営 API で指定席の写し直しを依頼する](../ops.md#指定席を写し直す)。各区画で未確定の仮押さえを解放し、DB の有効・使用済みチケットを仮押さえ ID とともに写す。全区画が終わるまで販売と確定を止めておけば、中断しても同じ日程で最初からやり直せる。
- 仮押さえの期限は、各 Durable Object が一番早い期限にアラームを掛けて解放する。アラームが遅れても、読み書きのたびに期限を見て、期限切れは空きとして扱う。
- 確定は、先に Durable Object で仮押さえを `sold` に変え（`commit`）、通ったときだけ PostgreSQL に書く。期限切れと確定の競り合いは Durable Object の中で順に決まる。`commit` は仮押さえの ID で冪等（同じ ID なら何度呼んでも同じ結果）。手順は [state-machines.md](state-machines.md) の「確定の手順」。
