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
| 定期処理（Worker の scheduled） | 期限直前・期限後の注文の照合（毎分）・outbox の取りこぼしの掃き出し・Durable Objects と DB の突き合わせ | — |
| `QueueCoordinator`・`QueueShard` | 待合室（[waiting-room.md](waiting-room.md)） | 購入の中身 |
| `ShopperSession` | 入場トークンの消費・本人の仮押さえと上限・本人の操作の直列化 | 在庫 |
| `SeatSection`・`StockPool` | 在庫と仮押さえ・確定（commit）・期限切れの解放 | 金額・会員の情報 |
| `ProviderGate` | 決済サービスの API の流量の枠 | — |
| PostgreSQL | 売れた事実と金額の正本・会員・監査 | 仮押さえ |
| Hyperdrive | DB への接続をまとめる。クエリのキャッシュは切る | — |
| Queues | 決済の通知と照合の依頼（`payment-events`）・後続の処理（`outbox`）を、少なくとも1回届ける | 順序（消費者は順序に依らない） |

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

### 決済を動かす

`paymentProvider(env, ctx)` は作成・取り消し・問い合わせ・返金・通知の署名検証の入口。作成には `payments.id`、返金には `refunds.id` を渡す。DB のコミット後に呼び、作成応答を受け取れなければ同じ `payments.id` で問い合わせる。返金の応答を失ったときは同じ決済 ID と返金 ID で返金額を照合する。決済の応答と通知のどちらにも会員情報を含めない。

開発サーバーの起動時に `MOCK_PAYMENT_OPTIONS` で JSON を渡す。既定は成功・即時応答・即時通知。例えば `MOCK_PAYMENT_OPTIONS='{"loseResponse":true,"notificationLoss":1}' pnpm dev` で、受付済みの書き込みの応答と通知を両方落とし、その後の状態を問い合わせられる。

| 設定 | 動き |
| --- | --- |
| `outcome` | `succeeded` で成功、`failed` でカード拒否、`processing` で処理中（取り消し可能） |
| `unavailable` | 全操作を受付前に一時停止する |
| `loseResponse`・`responseDelayMs` | 受け付けた書き込みの応答を失わせる、または指定ミリ秒遅らせる |
| `notificationDelayMs`・`notificationLoss` | 通知を指定ミリ秒遅らせる。欠落の確率は0から1（試験では1で必ず欠落） |

通知は DO の alarm から固定の `POST /api/webhooks/payments/mock` へ送る。`Mock-Signature` と生本文を決済口で検証する。再配送は同じイベント ID を使う。模擬の鍵は手元・テストでは起動時に生成し、staging では `MOCK_WEBHOOK_SECRET` を secret で渡す。

#### Stripe Checkout

Stripe の決済口はホスト型 Checkout を使う。カードと日本円を指定し、注文の `nextAction` に支払い URL を返す。戻り先は設定したオリジンの注文状態 API。入金は `checkout.session.completed` の支払状態と円額で確認し、`checkout.session.expired` は取り消しとして受ける。署名と環境を検証してから必要な項目を保存する。

ステージングで新規注文を Sandbox に接続するときは、設定の読み込み時に `PAYMENT_PROVIDER=stripe` と HTTPS の `STRIPE_RETURN_ORIGIN` を渡す。本番の新規注文は Stripe を使う。API 鍵 `STRIPE_SECRET_KEY` と通知鍵 `STRIPE_WEBHOOK_SECRET` は環境別の secret。照合・取り消し・返金には試行に保存した決済先を使う。実際の Sandbox 決済の確認手順と結果は #68 で扱う。

`payments.provider_payment_id` は Checkout Session ID。作成応答を失ったら、試行時刻から注文期限付近までの Session 一覧を、1回に1ページずつ照会する。アプリの決済期限は Checkout の自動失効より早いため、期限処理から開いた Session を失効させる。返金は Session の PaymentIntent に対する全額返金。初回送信時刻から24時間を過ぎた再配送は読み取り照合に限る。

Stripe の `STRIPE_LIMITS` は毎秒20・バケット容量1・同時8が初期値。SDK の各 HTTP 要求が同じ流量枠を使う。模擬決済の `PAYMENT_LIMITS` は JSON で `perSecond`（既定20）、`capacity`（5）、`concurrent`（8）を指定できる。作成・取り消し・照会・返金は試行ごとに枠を取り、全試行で5秒まで。枠不足は503と `Retry-After`。結果不明は照合へ渡す。

## いつでもデプロイできることの確かめ方

実際に出さなくても、出せる状態から外れたら PR で気づけるようにする。

- CI で `cf build --mode production` を回し、ビルドと設定の評価（束縛の型・必須の環境変数の有無）が通ることを確かめる。
- `cf deploy --prebuilt --dry-run` で、送る中身を確かめる（資格情報なしで回せるかは実装の段で確かめ、回せなければビルドと設定の検査までにする。#41）。
- デプロイの手順（資源の作成・secret・マイグレーション・順番）は実装の段で `docs/deploy.md` に書く（#41）。

デプロイの順番は、DB のマイグレーション（古い版のコードでも動く形）→ Worker。Durable Objects のクラスの削除・改名は戻せないので、他の変更と混ぜずに単独で出す。デプロイは販売の時間帯を避ける（Durable Objects がその場で作り直され、処理中の要求が失敗するため）。

## ディレクトリの構成と層

画面と Worker を1つの Vite のプロジェクトにし、`cf dev`（Cloudflare Vite plugin）で両方を手元の workerd で動かす。

```text
src/
  worker/     Worker の入口（fetch・queue・scheduled）と API のルート（Hono）
  web/        画面（React の SPA。入口は index.html → src/web/main.tsx）
  durable/    Durable Objects のクラス
  db/         スキーマ・マイグレーション・問い合わせ
  payments/   決済サービスの口と実装（Stripe・模擬）
  domain/     業務の判定（score・仮押さえ・状態遷移）。実行環境に依らない関数で、ここに単体テストを厚く書く
  lib/        土台の道具（暦日・区分値の型ガード・JSON）。src/ の他を読まない
cloudflare.config.ts   Worker の設定と環境の表
vite.config.ts
```

### 層の地図

上の段は下の段を読める。下から上は読めない。同じ段どうしは読めるが、循環は作らない。
正は `tests/layers.test.ts` の定数で、この表はその写し。置き場を足すときは両方を直す。

| 段 | 置き場 | 決まり |
| --- | --- | --- |
| 道具 | `scripts/`・`tests/`・`.claude/hooks/`・`*.test.ts(x)`・頂点の `*.config.ts` | 何でも読める。アプリからは読まない |
| 入口 | `src/worker/`・`src/web/` | `src/web` が読めるのは `src/domain`・`src/lib` と、`src/worker` の型（`import type`）だけ。`src/worker` は `src/web` を読まない |
| Durable Objects | `src/durable/` | |
| 外とのつなぎ | `src/db/`・`src/payments/` | |
| ドメイン | `src/domain/` | 土台だけを読む。DB・決済・実行環境に触らない |
| 土台 | `src/lib/` | `src/` の他を読まない |

- 画面の制限は、ブラウザに配る束に Worker 側の実装（DB のドライバ・秘密を扱うコード）を入れないため。API の型を画面と共有するときは `import type` で読む（実行時のコードには残らない）。
- ドメインを外とのつなぎより下に置くのは、業務の判定を Durable Objects と消費者の両方から同じ関数で呼び、実行環境なしで単体テストするため。

### 型検査の分け方

動く場所ごとに型の世界が違うので、tsconfig を4つに分け、厳格な設定は `tsconfig.base.json` から継ぐ。

| tsconfig | 対象 | 型の世界 |
| --- | --- | --- |
| `tsconfig.json` | 道具・テスト・設定ファイル | Node |
| `tsconfig.worker.json` | `src/` の画面以外と `cloudflare.config.ts` | Workers（`cf workers types` が `cloudflare.config.ts` から `.cloudflare/types` を生成する） |
| `tsconfig.web.json` | `src/web`・`src/domain`・`src/lib` | ブラウザ（DOM） |
| `tsconfig.workers-test.json` | Workers の上で走るテスト（`*.workers.test.ts`） | Workers に vitest を足したもの |

`src/domain` と `src/lib` は Worker 側と画面の両方で型検査されるので、どちらかの実行環境にしか無いものを使うと落ちる。

### 同じ判断を1箇所で決める

| 判断 | 寄せ先 | いつ作る |
| --- | --- | --- |
| 暦日・タイムゾーン（JST の固定オフセット）と現在時刻の取得 | `src/lib/time.ts`。テストは本番と同じ `TZ=UTC` で回す | 日付・時刻を扱う最初の段（#26） |
| 区分値の許可値 | `src/domain/statuses.ts`（DB の CHECK 制約もここから作る） | スキーマを作る段（#26） |
| 区分値の判定 | `isAllowed`（`src/lib/collections.ts`）。`as` で広げた `includes` は eslint が落とす | 済み |
| 環境の差（mode ごと） | `cloudflare.config.ts` の `ENVIRONMENTS` | 済み |
| 外部の呼び出し | 決済は `src/payments/` の `PaymentProvider`、メールも同じ形の口1つ | 外部の連携を書く段（メールは #27、決済は #32） |
| API の入口（認証・入力の検査・エラーの形） | `src/worker/` の Hono のミドルウェア | 認証を作る段（#27） |
| 認可の判定 | 判定の関数1本 | 認証を作る段（#27） |
| 画面をまたぐ文言 | `src/web/copy/` | 画面を作る段（#37） |

使わないコードを先に置かないので、寄せ先のファイルは使う最初の段で作る。それまでに同じ判断を2箇所で書きそうになったら、その時点で作る。

### やらないと決めたこと

| やらないこと | 理由 | 考え直す条件 |
| --- | --- | --- |
| `cf init` の雛形が入れる Vite+（`vp` の check・format・test） | テストは Vitest、lint は自前のルールを持つ eslint、整形は prettier で回っていて、道具を二重に持つことになる（品質ゲートの issue #8 で見直して、採らないと決めた） | eslint の自前のルールと型情報つきのルールを同じ形で持てると分かったとき |
