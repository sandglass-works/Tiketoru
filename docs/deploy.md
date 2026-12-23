# デプロイの手順

このリポジトリで実行するのは本番モードのビルドと dry-run まで。以下の資源準備と更新は、実環境へ出す担当者のための手順で、CI は実行しない。

## 資格情報なしで確かめる

CI と pre-push はどちらも `pnpm gate` を呼ぶ。`scripts/gate.sh` のレーン A が、次の順で同じ作業場所の生成物を検査する。

1. `pnpm build`（`cf build --mode production`）で Worker と画面をビルドする。この工程にだけ、Hyperdrive の ID に全桁ゼロのダミー、レート制限に検査用の名前空間、Turnstile のホスト名に `example.invalid`、公開サイトキーに `public-example`、メールの送信元に `test@example.com`、Stripe の戻り先に `https://example.invalid` を渡す。通常のビルドでは対象環境の値を渡す。
2. ビルドが成功したら `pnpm deploy:check`（`cf deploy --prebuilt --dry-run`）で直前の生成物を読む。固定版の CLI で、ログイン・API トークンなしで Worker の束縛と静的ファイルを検査できる。ビルド失敗時には以前の生成物を使わない。

dry-run が検査するのはローカルの生成物まで。実環境の資源の存在、DB への接続、secret の内容は各環境の担当者が確認する。ゲートの生成物にはダミー値が入るので、実環境用には対象の値でビルドし直す。

## 環境ごとに資源を準備する

まず対象のアカウントと mode（`staging` または `production`）を決める。資源の作成時とリリース時は同じ対象を使い、`CLOUDFLARE_ACCOUNT_ID` は実行環境で指定する。Worker 名と束縛は対象リビジョンの `cloudflare.config.ts` で確認する。

| 資源 | 準備と照合 |
| --- | --- |
| PostgreSQL | staging と production に別の DB を用意する。本番は HA 構成にする。DDL 用の所有者と、アプリ用の非所有者ログインロール `tiketoru_app` を分ける。初回マイグレーションがこのロールに権限を付与する。 |
| Hyperdrive | 対象 DB に `tiketoru_app` で接続する構成を作り、クエリキャッシュを無効にする。発行された ID を `HYPERDRIVE_ID` に渡す。 |
| Queues | Worker 名に `-payment-events` と `-outbox` を付けた2本と、それぞれの末尾に `-dlq` を付けた2本を対象アカウントに用意する。作成には `pnpm exec cf queues create --queue-name <名前>` を使う。通常キューの consumer と転送先の DLQ は Worker 設定の `triggers.queue` が結ぶ。 |
| Durable Objects | `worker.exports` で指定したクラスを SQLite ストレージで作成する設定を確認する。名前空間は Worker のデプロイで作成される。模擬決済の `MockPayment` は staging にだけ含める。 |
| Analytics Engine | 対象アカウントで有効にし、束縛 `BUSINESS_METRICS` のデータセット名を確認する。Worker 名のハイフンをアンダースコアに変え、末尾に `_business` を付けた名前になる。 |
| レート制限・Turnstile | 会員向けのレート制限に環境別の数値の名前空間を割り当て、`MEMBER_LIMIT_NAMESPACE` に渡す。Turnstile のウィジェットに対象ホストを登録し、同じホスト名（スキーム・パスを含めない）を `TURNSTILE_HOSTNAME` に、ウィジェットの公開サイトキーを `TURNSTILE_SITE_KEY` に渡す。 |

`HYPERDRIVE_ID`、`MEMBER_LIMIT_NAMESPACE`、`TURNSTILE_HOSTNAME`、`TURNSTILE_SITE_KEY` はビルド時の必須設定。staging・production では未設定・空文字・空白だけの値で設定の評価が失敗し、エラーに変数名が出る。development・test は手元用の束縛で動く。

本番の新規注文は常に Stripe を使う。staging で Stripe Sandbox を使うときは `PAYMENT_PROVIDER=stripe` を指定する。どちらも Checkout の戻り先 `STRIPE_RETURN_ORIGIN` が必須で、認証情報を含まない HTTPS の URL からオリジンを取り出せないとビルドが止まる。staging で新規注文を模擬決済に戻しても、既存の Stripe 注文の照合・返金には戻り先と鍵を引き続き渡す。`STRIPE_LIMITS` は省略時に[既定の流量枠](design/architecture.md#stripe-checkout)を使う。

## メールの送信と到達確認

1. 本番アカウントで [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/) に送信ドメインを登録し、DNS の検証が完了したことを確認する。会員へのトランザクションメールの送信に使えることと送信枠を照合する。
2. production ビルドの環境変数 `MAIL_FROM` に検証済みドメインの送信元アドレスを1つ指定する。未指定や形式不正ではビルドが失敗する。`EMAIL` の[送信元の制限](https://developers.cloudflare.com/email-service/configuration/send-bindings/)と送信時の From に同じ値が入る。メール専用の API 鍵は不要。staging では送信せず、手元とテストではログで受け取る。
3. 本番への更新後、許可された受信先でコードを1回要求する。受信箱で送信元とコードの到達を確認し、10分以内に入力する。ログインでき、同じ受信箱にコードを含まない成功通知が届くことまで確かめる。送信 API の受付と受信箱への到達は別々に確認する。記録に残すのは時刻と結果だけにし、宛先・コード・Cookie・メール本文は載せない。

コード配信の503では60秒以上待って再送する。成功通知に失敗した場合はログの `login_notice_failed` を確認する。通知だけの自動再送は行わない。購入確認メールは同じ送信元を使い、配信に失敗すると outbox の未送信行から再試行する。配信受付後に DB の確定が失敗すると、同じ購入のメールが重複する場合がある。

## Worker に渡す secret

次の値は環境ごとに用意し、新しい Worker の版と一緒に `--secrets-file` で渡す。ファイルはリポジトリの管理外に置き、パスだけをリリース担当者の実行環境の `WORKER_SECRETS_FILE` に設定する。

| secret | 内容 |
| --- | --- |
| `LOGIN_CODE_SECRET`、`TURNSTILE_SECRET` | ログインコードを保護するランダムな鍵（32文字以上）と、対象ウィジェットの Siteverify 用 secret。 |
| `ADMISSION_KEYS` | 整理券・入場トークンの署名鍵の配列。先頭に発行用の鍵を置く。 |
| `TICKET_KEYS`、`GATE_DEVICES` | 発券用の Ed25519 JWK 配列と、入場口の端末・日程・資格情報ハッシュの配列。形式と鍵の切替順は[セキュリティ設計](design/security.md)を参照。 |
| `STRIPE_SECRET_KEY`、`STRIPE_WEBHOOK_SECRET` | 対象の Stripe 環境に対応する API 鍵と webhook の署名鍵。Worker が実行時に使用し、ゲートのビルドや dry-run は鍵の実値を必要としない。 |
| `MOCK_WEBHOOK_SECRET` | staging の模擬決済通知の署名鍵。 |

運営スタッフ認証に Access を使う版では発行者 `STAFF_ACCESS_ISSUER` と対象 `STAFF_ACCESS_AUDIENCE` をビルドに渡し、付与した権限を `STAFF_GRANTS` の secret にする。

## 公開の入口

`cloudflare.config.ts` はどの環境でも `workersDev` と `previewUrls` を無効にしてあり、デプロイしただけでは URL が付かない。公開するときは、次のどちらか1つだけを開ける。

- **独自ドメイン**: `domains` に書く。`workersDev` は無効のままにする。`workers.dev` にはゾーンの WAF とレート制限の規則が掛からず、開けておくと迂回路になる。
- **`workers.dev`**: 独自ドメインを使わないときだけ `workersDev: true` にする。`previewUrls` は無効のままにする。

staging は模擬決済を持つので、どちらで開けるときも先に Worker 全体を [Cloudflare Access](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) で保護する。外から届く決済の通知（`/api/webhooks/payments/`）も Access に止められるので、Stripe Sandbox をつなぐ前に通し方を決める。

## 更新する順番

1. **販売時間帯を避ける。** 更新時に Durable Objects のインスタンスが作り直され、処理中の要求が失敗しうる。クラスの削除・改名は他の変更と分けて単独で出す。削除対象のストレージと改名元・先の対応を事前に確認する。削除したストレージは旧 Worker に切り戻しても復元できない。
2. **対象環境用にビルドする。** 同じリビジョンで `pnpm install --frozen-lockfile`、`pnpm exec cf build --mode staging` の順に実行する。本番では `--mode production` を指定する。`pnpm deploy:check` で Worker 名・束縛・静的ファイルを確認し、以降はこの生成物を使う。
3. **先に DB を更新する。** 適用前にバックアップからの復旧点と対象 DB・接続ロールを照合する。稼働中の旧 Worker からも読めて書ける変更を先に適用する。列の削除など旧版を壊す変更は、その列を使う版を退役させた後に分けて適用する。
4. **DB の成功後に Worker を更新する。** 対象環境で `pnpm exec cf deploy --prebuilt --secrets-file "$WORKER_SECRETS_FILE"` を使う。更新した版と `/api/health` の応答、2本のキューの consumer と DLQ、毎分の照合トリガーを確認する。Worker の切り戻しには適用後の DB と互換性のある旧版を使い、適用済みの DB を自動で巻き戻さない。

手順3では DDL 用ロールで PostgreSQL に直接接続し、同じリビジョンの `scripts/db/migrate.ts` の `runMigrations` を使う。リリース環境に対象の接続文字列を `MIGRATION_DATABASE_URL` として渡し、次をリポジトリのルートで実行する。`pnpm db:migrate` は手元のループバック DB 専用。

```sh
pnpm exec node --input-type=module <<'JS'
import { Client } from "pg";
import { runMigrations } from "./scripts/db/migrate.ts";

const connectionString = process.env.MIGRATION_DATABASE_URL;
if (!connectionString) throw new Error("MIGRATION_DATABASE_URL が必要です");
const client = new Client({ connectionString });
await client.connect();
try {
  await runMigrations(client);
} finally {
  await client.end();
}
JS
```

専用接続の advisory lock で並行適用を直列化し、適用履歴に従って SQL を流す。エラーなら Worker 更新を止める。ロック待ちが5秒を超えた場合は競合解消後に再実行し、1文が120秒を超えた場合は変更を分割する。
