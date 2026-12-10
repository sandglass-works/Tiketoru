# 全体の構成

## 構成図

```mermaid
flowchart TB
  user["購入者（ブラウザ）"]
  gate["入場口の端末"]
  psp["決済サービス（Stripe）"]
  mail["メールの送信"]

  subgraph cf["Cloudflare"]
    edge["拠点: DDoS 対策・WAF・Super Bot Fight Mode・キャッシュ"]
    subgraph worker["Worker: tiketoru"]
      assets["Static Assets（SPA）"]
      api["fetch: API（Hono）"]
      consumer["queue: 確定・返金・発券・メール"]
      cron["scheduled: 照合・outbox の掃き出し"]
    end
    subgraph dos["Durable Objects（公演ごと）"]
      qc["QueueCoordinator"]
      qs["QueueShard × N"]
      ss["ShopperSession（会員ごと）"]
      sec["SeatSection（区画ごと）"]
      pool["StockPool（席種ごとに分割）"]
    end
    pg_gate["ProviderGate"]
    queues[["Queues: payment-events・outbox（DLQ つき）"]]
    hd["Hyperdrive（接続のプール）"]
    ts["Turnstile"]
  end

  subgraph db["PostgreSQL（東京・同期レプリカ・自動フェイルオーバー）"]
    primary[("primary")]
    standby[("standby")]
  end

  user --> edge --> assets
  edge --> api
  api --> ts
  api --> qs
  qs <--> qc
  api --> ss --> sec
  ss --> pool
  api --> hd --> primary
  primary -. 同期 .-> standby
  api --> pg_gate --> psp
  psp -->|通知| api
  api --> queues --> consumer
  consumer --> sec
  consumer --> pool
  consumer --> hd
  consumer --> mail
  consumer --> pg_gate
  cron --> hd
  cron --> queues
  gate --> api
```

## 責務の分担

| 部品 | 受け持つこと | 持たないこと |
| --- | --- | --- |
| Static Assets | 画面（SPA）の配信。どのパスも `index.html` に落とす | — |
| API（Worker の fetch） | 認証・入力の検査・トークンの検証・Durable Objects と DB の呼び出し・決済の通知の受け口 | 状態（毎回 Durable Objects か DB から読む） |
| 消費者（Worker の queue） | 決済の通知からの確定・返金・発券の通知・メール | 画面への応答 |
| 定期処理（Worker の scheduled） | 期限を過ぎた注文の照合（毎分）・outbox の取りこぼしの掃き出し・Durable Objects と DB の突き合わせ | — |
| `QueueCoordinator`・`QueueShard` | 待合室（[waiting-room.md](waiting-room.md)） | 購入の中身 |
| `ShopperSession` | 入場トークンの消費・本人の仮押さえと上限・本人の操作の直列化 | 在庫 |
| `SeatSection`・`StockPool` | 在庫と仮押さえ・確定（commit）・期限切れの解放 | 金額・会員の情報 |
| `ProviderGate` | 決済サービスの API の流量の枠 | — |
| PostgreSQL | 売れた事実と金額の正本・会員・監査 | 仮押さえ |
| Hyperdrive | DB への接続をまとめる。クエリのキャッシュは切る | — |
| Queues | 決済の通知（`payment-events`）と後続の処理（`outbox`）を、少なくとも1回届ける | 順序（消費者は順序に依らない） |

## Worker の分け方

画面の配信・API・消費者・定期処理・Durable Objects のクラスを、**1つの Worker** に載せる。

- 画面と API が同じオリジンになり、CORS と別ドメインの Cookie の扱いが要らない。
- 自分の Durable Objects は `ctx.exports` から型つきで呼べ、束縛を書かずに済む。
- Workers は要求ごとに横へ広がるので、Worker を分けても集中への強さは変わらない。

分けるのは次のときにする。

- 利用者が海外にも広がり、拠点と DB の往復が遅さに効いてきたとき: DB に触る処理を別の Worker にし、配置の指定（`placement.region` で DB のあるリージョン）を付けて、サービスバインディングでつなぐ。いまは利用者が日本・DB が東京なので、拠点と DB の往復は短く、配置の指定は要らない。
- 消費者の CPU 時間が画面の応答に響くと測れたとき。

## 環境

`cloudflare.config.ts` を関数の形にし、mode で分ける。Worker の名前も mode ごとに変え、本番とステージングが同じ Worker を上書きしないようにする。

| 環境 | mode | 動かし方 | DB | 決済 | メール |
| --- | --- | --- | --- | --- | --- |
| 手元 | `development` | `cf dev`（Cloudflare Vite plugin） | Docker の PostgreSQL（Hyperdrive の手元の接続先） | 模擬 | ログに出す |
| テスト | `test` | Vitest（`@cloudflare/vitest-plugin`） | Docker の PostgreSQL | 模擬 | ログに出す |
| ステージング | `staging` | `cf deploy --mode staging` | 本番と同じ製品の小さい構成 | 模擬と Stripe のテスト環境 | 送らない |
| 本番 | `production` | `cf deploy --mode production` | HA 構成 | Stripe | 送る |

- **模擬の決済**は、本物と同じ口（`PaymentProvider`）を持ち、遅延・失敗・通知の欠落・結果の不明を設定で起こせる。負荷試験と障害の試験はこれで回す。本番の mode では束縛ごと作らない。
- **アカウント ID** は `cloudflare.config.ts` に書かず、`CLOUDFLARE_ACCOUNT_ID` の環境変数で渡す。
- **資源の ID**: Queues は名前で指すので ID が要らない。Hyperdrive の設定の ID は環境変数から読む（無ければデプロイを止める）。どれもリポジトリに書かない（[../public-repo.md](../public-repo.md)）。
- **secret**（署名鍵・決済サービスの鍵）は `cf deploy --secrets-file` で新しい版と一緒に上げる。手元は gitignore したファイルに置く。

## いつでもデプロイできることの確かめ方

実際に出さなくても、出せる状態から外れたら PR で気づけるようにする。

- CI で `cf build --mode production` を回し、ビルドと設定の評価（束縛の型・必須の環境変数の有無）が通ることを確かめる。
- `cf deploy --prebuilt --dry-run` で、送る中身を確かめる（資格情報なしで回せるかは実装の段で確かめ、回せなければビルドと設定の検査までにする）。
- デプロイの手順（資源の作成・secret・マイグレーション・順番）は実装の段で `docs/deploy.md` に書く。

デプロイの順番は、DB のマイグレーション（古い版のコードでも動く形）→ Worker。Durable Objects のクラスの削除・改名は戻せないので、他の変更と混ぜずに単独で出す。デプロイは販売の時間帯を避ける（Durable Objects がその場で作り直され、処理中の要求が失敗するため）。

## ディレクトリの構成（予定）

実装の段で、層の向きをテストで守る形にして確定する。

```text
src/
  web/        画面（React・TanStack Router）
  worker/     Worker の入口（fetch・queue・scheduled）と API のルート
  durable/    Durable Objects のクラス
  domain/     業務の判定（score・仮押さえ・状態遷移）。実行環境に依らない関数で、ここに単体テストを厚く書く
  db/         スキーマ・マイグレーション・問い合わせ
  payments/   決済サービスの口と実装（Stripe・模擬）
  lib/        土台の道具（暦日・トークン・JSON）
cloudflare.config.ts
```
