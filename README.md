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

コード送信は202、コード交換とログアウトは204、本人照会は200と本人の ID・メールを返す。本番のメール送信は #54 で接続し、それまではコード発行を503で閉じる。
