# 何をどれで確かめるか（テストの層と品質ゲート）

規約は文章ではなく、破ったら落ちる検査で持つ。その検査を push の前と CI で同じように回す。
決まりの正はそれぞれの設定ファイルとテストで、この文書はその理由と表。

## テストの層

どの層で走るかはファイルの拡張子だけで決める（`vitest.config.ts`）。置き場で迷わないようにするため。全層 `TZ=UTC` で回す（本番の Workers は UTC なので、手元の時刻帯で通ってしまう日付の不具合を手元で出す）。

| 層 | 拡張子 | 何を確かめるか | 回すもの |
| --- | --- | --- | --- |
| node | `*.test.ts` | 業務の判定（`src/domain`）・土台の関数・道具。走査テスト（ソースを読んで規約違反を落とす） | `pnpm test` |
| workers | `*.workers.test.ts` | Workers の実行環境（workerd）の上の振る舞い。入口・束縛・Durable Objects・Queues。`cloudflare.config.ts` の mode `test` を読む | `pnpm test` |
| shell | `*.shell.test.ts` | git のフック・スクリプト・dev サーバーを子プロセスごと起こすもの | `pnpm test:shell` |
| 実ブラウザ | `*.test.tsx` | Playwright の Chromium で、会員に見える画面と操作 | `pnpm test` |
| 実 DB | `*.db.test.ts` | PostgreSQL の制約と SQL。CI のゲートでも回す | `pnpm test:db` |

- どのテストファイルもちょうど1つの組まれた層に入ること・組んだ層がどれも1件以上を持つことは `tests/test-layers.test.ts` が見る。層に当たらない拡張子はここで落ちる。
- 実サーバーが要らない確認は、必ず上の層（ゲートが回すもの）に書く。手で流す層は、流さなかった回は何も守っていない。
- Workers の上で動かす必要が無い判定は node の層に書く（速い）。束縛や実行環境の振る舞いに触れるものだけ workers の層に置く。

### 実ブラウザ

最初に `pnpm browser:install` で headless Chromium を用意する。画面だけなら `pnpm test --project browser` で回せる。1280×800・日本語ロケール・UTC・アプリと共通の CSS（`src/web/app.css`）で描画し、テストの前にマウスポインタを画面外へ戻す。Vite の事前バンドルはプロセスごとの置き場に毎回作り、終了時に消す。

画面の JSX には `pnpm lint` で Oxlint の `jsx-a11y` を掛ける。この版で提供される jsx-a11y のルールと不安定な入れ子の部品を検査する。ページのタイトル、実際のフォーカスと IME 操作はブラウザ層で確かめる。ルールは `.oxlintrc.json` に置く。

### 実 DB

`VITEST_DB=1 pnpm exec vitest run --project workers` は、マイグレーション済みの専用 DB をテスト用 Hyperdrive に接続する。会員 API のログイン・失効と、作成 POST の冪等応答を workerd から実 DB まで検証する。CI の品質ゲートはこの組み合わせも回す。

手元ではテスト用の PostgreSQL コンテナを起こし、公開したポートを渡す。次の例は空きポートを使い、終了時に自分が起こしたコンテナを止める。

```sh
(
  set -e
  db_container=$(docker run --rm -d -p 127.0.0.1::5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17-alpine)
  trap 'docker stop "$db_container" >/dev/null' EXIT
  for attempt in $(seq 1 30); do
    docker exec "$db_container" pg_isready -h 127.0.0.1 -U postgres >/dev/null && break
    sleep 1
  done
  db_port=$(docker port "$db_container" 5432/tcp)
  PGPORT=${db_port##*:} pnpm test:db
)
```

`VITEST_DB=1` のときだけ DB の層が加わる。CI の `quality-gate` は PostgreSQL をサービスとして起動してこの値を渡す。手元でも同じコンテナに対して `PGPORT=<ポート> VITEST_DB=1 pnpm gate` で全層を回せる。

`*.db.test.ts` では `tests/db/fixture.ts` の `dbTest` を使い、引数の `db` からクエリを送る。実行ごとに空の雛形に開発 DB と同じマイグレーション（`src/db/migrations/`）を適用し、ファイルごとに雛形から複製した DB を渡す。作成・削除は `tiketoru_test_` と UUID で生成した名前だけに限る。接続先にはループバックアドレスだけを許す。

### 手で流す層

| 層 | 道具 | 流す時機 |
| --- | --- | --- |
| 変異テスト | StrykerJS と Vitest | 重要な純関数を変更したとき。`pnpm test:mutation src/lib/collections.ts` のように対象を指定し、関連するテストで検出できた変異の数を見る |
| 負荷試験 | k6（[design/load-test-plan.md](design/load-test-plan.md)） | 実装の段ごとに手元で取り合い（S3）と整合性の検査。待合室・確定の流れができた段で対応するシナリオを足す（#39）。ステージングに出せる状態になったら全シナリオ |
| E2E | `pnpm test:e2e`（固定版 Playwright・割当ポートの通常 Worker・実 PostgreSQL・模擬決済） | リリースの前と、画面・送信を触った回 |

購入 E2E は [README の DB と入場口の手順](../README.md) に従い、worktree でサンプル公演と署名鍵を用意して `pnpm dev` を起動する。同じ worktree の別の端末で `pnpm test:e2e` を実行し、開発サーバーに出た6桁のコードを入力する。公演選択から待合室、指定席の仮押さえ、模擬決済、注文確定と入場用 QR の描画までを通す。実行ごとに新しいテスト用メールアドレスを使い、1席を購入する。QR の署名と端末での使用済み記録は入場口のテストが確かめる。

手元の S3 は `pnpm load`、取り合いから発券までの少数版は workers と実 DB の層で回す。[負荷試験の実行と結果の読み方](load-testing.md)

## eslint と走査テストの分担

| 置き場 | 置くもの | 例 |
| --- | --- | --- |
| eslint（`eslint.config.ts`） | 1ファイルを読めば決まる規約 | 推奨一式・約束（Promise）の扱い・宣言で推論された `any`・react-hooks・1ファイルの行数・禁じた書き方の台帳（`scripts/eslint/restricted-syntax.ts`） |
| 走査テスト（`tests/`） | 台帳・「在ること」・複数ファイルの突き合わせ | 層の地図・import の循環・型検査の網羅・作業の置き場の除外・ゲートの形・公開の見張り・CI とフックの決まり・番号の無い先送り |

- 禁じた書き方は、組み込みの `no-restricted-syntax` を項目ごとに別名（`scan/<名前>`）で登録する。同じルール名の設定は後に書いた方が前を上書きするので、1つの名前では項目ごとの例外が持てない。例外にファイルを名指ししたら、その項目が実際に当たることをテストが確かめる（要らなくなった例外を残さない）。
- 走査テストのファイルの集め方は `tests/lib/sources.ts` の1本に寄せる。0件なら例外にし、各テストに「空振りしていない」（件数の下限と、陽性・陰性の見本を検査関数に当てる）を置く。報告は `相対パス:行（理由）` の配列を空配列と比べ、直し方を失敗メッセージに書く。
- 走査は「そう書いてあるか」しか見ない。振る舞いはテストで確かめ、走査と対で持つ。
- 設定ファイルの文字列を自分で解釈しない。対象のファイル・無視される置き場は、ツール自身（tsc の解決・`ESLint#isPathIgnored`・`prettier.getFileInfo`）に聞く。
- テストから子プロセスを起こすときは `tests/lib/child-env.ts` の `childEnv()` を渡す。同期の呼び出しには必ず `timeout` を付ける（`tests/child-process.test.ts`）。既定は `CHILD_TIMEOUT_MS` で、個別に延ばすときも親のテストより短くする。

## 品質ゲート

中身は `scripts/gate.sh` の1本。CI（`.github/workflows/ci.yml`）・push の前（`.husky/pre-push`）・手で叩く `pnpm gate` が同じものを呼ぶ。工程を CI と手元で書き分けないので、片方だけが弱まることが無い。

| レーン | 工程 | 直列にする理由 |
| --- | --- | --- |
| A | typecheck → lint → build → deploy:check | 型の生成後に lint と build が読み、本番ビルドの生成物で [デプロイの dry-run](deploy.md) を行う |
| B | browser:install → test | Chromium を用意してから画面を描画する。CI では実 DB のテストも回す |
| C | format:check → duplicates → unused → audit:prod | ソースの検査と本番依存の監査を同じレーンで回す |
| D | browser:install → test:shell | ブラウザの通信制限も実プロセスで確かめる。Chromium の準備を B と共有し、テストは並行で回す |

- 最初に Node のメジャー版（`.nvmrc`）を確かめ、git のフックが入れる `GIT_DIR` などを外す。
- 先に落ちた工程で打ち切らず、落ちた工程のログだけをまとめて出す。工程を回す `step` は `scripts/lib/gate-step.sh` に置き、中の変数を全部 `local` にする（呼ぶ側の `rc` を書き換えると、前の工程の失敗が消えて「通過」になる）。
- 通常テストと shell のワーカー総数は、手元・CI ともに利用可能な CPU 数の2倍（最大8）。4 CPU 以上では通常5・shell 3に配分する。1 CPU でも各工程に1ワーカーを割り当てる。
- テスト工程は成功時にもテストとフックの合計実行時間が長い5ファイルを表示する。制限の半分を超えた全ケース、監視対象のファイルの最長ケース、コード品質ツールの各ケースは実測・制限・残り時間も表示する。端末 CLI は操作ごとの内訳、worktree は完走した `wt:new` 子プロセスの最大時間を出す。
- pre-commit は公開の見張りと lint-staged（`eslint --fix` と prettier）だけ。検査の本体は push の前に回す。
- 形は `tests/gate.test.ts`、`step` の振る舞いは `tests/gate.shell.test.ts` が固定する。
- ブラウザのダウンロードは初回と Playwright の対応版が変わった回に行う。

### 依存の更新と監査

- 新しい版の解決では [pnpm の minimumReleaseAge](https://pnpm.io/10.x/settings#minimumreleaseage) で公開から7日（10,080分）待つ。対象は開発用と間接依存を含む。既存の lockfile を凍結して使うインストールでは版を選び直さない。更新 PR では lockfile の差分と公開日も確認する。
- `pnpm audit:prod` は [pnpm audit](https://pnpm.io/10.x/cli/audit) で本番の直接・間接依存を調べる。high と critical は手元・CI とも失敗にする。該当する依存を更新または取り除き、同じゲートを通す。レジストリの障害で判定できない場合も止め、復旧後に再実行する。
- 待機と監査の除外は設けない。緊急の修正で待機を短縮する必要が生じたら、対象の版・理由・失効日を明記し、期限切れで落ちる検査と一緒にポリシー変更としてレビューする。

### 重複と未使用のコード

`pnpm duplicates` は jscpd でソースを比較し、5行かつ50トークン以上の重複のうち、`.jscpd-baseline.json` に無いものを報告する。コメントと空白は比較から外す。基準線を見直すときは `pnpm exec jscpd --update-baseline .` を実行し、指紋の差分をレビューする。

jscpd が拾うのは字面の写しだけ。名前や形を変えた同じ処理、標準機能や既存の依存の自作は拾えないので、PR を出す前に skill `pr` の点検の段（`.claude/skills/pr/review.md`）で見る。

`pnpm unused` は Knip で未使用の export・ファイル・依存を検査し、1件でも見つかれば落とす。実行時の入口は `knip.jsonc` に置く。Vitest の DB 層を有効にしてセットアップまで静的にたどるので、検査に DB 接続は要らない。

`pnpm lint` の `tiketoru/no-any-declaration` は、変数・引数・分割代入の束縛・プロパティ・型別名について、TypeScript が宣言位置で求めた型を調べる。`const value = JSON.parse(text)` のように型が `any` になる場合は、`unknown` で受けて使う前に絞る。

### 整形

prettier（幅120）。Markdown は整形しない（表の列を空白で揃えるので、セル1つの書き換えで表全体が差分になり、エージェントが読む字数も増える）。

### やらないと決めたこと

| やらないこと | 理由 | 考え直す条件 |
| --- | --- | --- |
| lint と formatter のキャッシュ・build の型検査の省略 | キャッシュは検知の漏れを生みうる | ゲートが遅くなったとき。先に工程ごとの秒数を測る |
| 変異テストを常設のゲートに入れる | 遅く、結果が揺れる。重要な純関数を触ったときに名指しで手で流す | — |
| Vite+（`vp`）の check・format・test に寄せる | テストは Vitest、lint は自前のルールを持つ eslint で回っていて、道具を二重に持つことになる | eslint の自前のルールと型情報つきのルールを同じ形で持てると分かったとき |
