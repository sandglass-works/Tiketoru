# Tiketoru

販売開始の瞬間にアクセスが集中する公演のチケットを、二重販売なく売るための販売システム。

設計と進め方は [docs/README.md](docs/README.md) から。

## 手元で動かす

Node.js 24 と pnpm（`package.json` の `packageManager` の版）を使う。

```sh
pnpm install   # git のフック（公開の見張り）も入る
pnpm dev       # 画面と API を手元の Workers の実行環境で動かす（cf dev）
pnpm gate      # 型検査・lint・テスト・本番 mode のビルド（CI の quality-gate と同じ中身）
```

### DB を使うとき

作業中の worktree で Docker Compose を起動する。PostgreSQL 17 のデータはプロジェクト別の volume に保存し、接続はループバックの空きポートで受ける。次のコマンドは同じシェルで実行する。

```sh
docker compose up -d --wait
db_address=$(docker compose port postgres 5432)
export PGPORT=${db_address##*:}
export CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE="postgresql://tiketoru_app:unused@127.0.0.1:${PGPORT}/tiketoru"
pnpm db:migrate
pnpm db:seed
pnpm dev
```

`db:migrate` は所有者で接続し、ローカルのアプリ用ロールと表を用意する。Worker は `ENVIRONMENTS` の Hyperdrive 束縛でアプリ用ロールに接続する。`unused` はローカルの trust 認証で参照されない入力欄。実 DB テストは同じポートに対して `pnpm test:db` で実行できる。終わったら `pnpm dev:stop` と `docker compose stop` でこの作業場所のサービスを止める。

`pnpm db:seed` は指定席50,000席（25区画）と自由席5,000枚のサンプル公演を作る。片方だけ作るときは `--kind reserved` または `--kind general` を付ける。再実行しても投入済みの公演や販売数は維持される。`GET /api/events` の公演 ID を `GET /api/events/{eventId}` に渡すと日程が分かり、その日程 ID で `GET /api/performances/{performanceId}` から会場・席種・価格を確認できる。

スキーマを変更するときは `src/db/schema/` と区分値の `src/domain/statuses.ts` を編集し、`pnpm db:generate` で次の SQL を生成する。SQL の制約・権限・既存行への影響を読み、`pnpm db:migrate` と `pnpm test:db` で確かめる。適用済みの SQL を後から変えると検証済みの履歴を再現できなくなる。

### ブラウザで購入する

下記の入場口の手順で署名鍵を用意して開発サーバーを起動し、その作業場所の URL を開く。公演を選び、メールに代わってログに届くコードでログインする。待合室から席を選び、期限内に決済すると「この注文のチケットを見る」から QR を表示できる。開発は公式テストトークンと模擬決済を使う。通常環境の Turnstile は公開する `TURNSTILE_SITE_KEY` と既存のサーバー側設定を組み合わせる。

### 手元でログインを確認する

DB と `pnpm dev` を起動し、同じ worktree の別の端末で次を実行する。コード送信は Siteverify に接続する。開発用の公式テストトークンを使うと、開発サーバーのログに6桁のコードが出る。[Turnstile のテスト鍵](https://developers.cloudflare.com/turnstile/troubleshooting/testing/)

```sh
origin="http://localhost:$(cat .dev-port)"
curl -i "$origin/api/auth/login-codes" -H "Origin: $origin" --json '{"email":"test@example.com","turnstileToken":"XXXX.DUMMY.TOKEN.XXXX"}'
read -r code
jar=$(mktemp)
curl -sS -o /dev/null -w '%{http_code}\n' -c "$jar" "$origin/api/auth/sessions" -H "Origin: $origin" --json "{\"email\":\"test@example.com\",\"code\":\"$code\"}"
curl -b "$jar" "$origin/api/me"
curl -i -b "$jar" -X DELETE "$origin/api/auth/sessions/current" -H "Origin: $origin" -H 'Content-Type: application/json'
rm "$jar"
```

コード送信は202、コード交換とログアウトは204、本人照会は200と本人の ID・メールを返す。本番のメールには [送信元の設定と到達確認](docs/deploy.md#メールの送信と到達確認) が必要。

### 手元でチケットを読み取る

データを投入した日程の UUID を使い、作業中の worktree で1回 `pnpm gate:device setup --performance <日程UUID>` を実行する。Worker の署名鍵と、入場口の端末1台の資格情報を別々のファイルに作る。既存の設定には上書きしない。

DB の接続先を設定したシェルで、次のように Worker の設定を渡して開発サーバーを起動する。

```sh
(set -a; . ./scratch/gate/worker.env; pnpm dev)
```

同じ worktree の別のシェルで、端末に公開鍵を保存する。

```sh
set -a
. ./scratch/gate/device.env
set +a
pnpm gate:device keys
```

ログインした会員の `GET /api/me/tickets` でチケットを選ぶ。詳細 API の `qr` 文字列を読取機からの入力として標準入力に渡す。例えば会員の Cookie ファイルが `$jar`、有効なチケット ID が `$ticket_id` の場合は次のように試せる。

```sh
origin="http://localhost:$(cat .dev-port)"
curl -fsS -b "$jar" "$origin/api/tickets/$ticket_id" | jq -er '.qr' | pnpm -s gate:device read
pnpm gate:device sync
```

`read` は通信せずに署名と日程を確認し、SQLite に読取を記録する。回線が戻ったら `sync` でまとめて送る。`accepted` が返ったチケットは会員の一覧で `used` になる。応答を失っても同じ端末から `sync` をやり直せる。鍵の入れ替え時は発券側が切り替わる前に `keys` をもう一度実行する。
