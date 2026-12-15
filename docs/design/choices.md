# 選定の台帳

汎用の処理を自作する前に引く表。1分野1行で、採ったもの・標準機能へ寄せたもの・自作を続けるものを持つ。
比べた中身と長い理由は、決めた記録（issue）か元の設計資料に置き、ここには結論だけを書く。版は書かない（`package.json` が正）。

## 使い方

- 汎用の処理（ドメインを読まない処理）を書く前に、まずこの表を引く。載っている分野は調べ直さない。
- 載っていなければ「標準機能 → 既存の依存 → 新しいライブラリ」の順に当たる。新しいライブラリまで探すのは、下の「間違えやすい分野」のときと、数行のヘルパーでは済まない汎用の処理のとき。
- 調べたら、採らなかった結論も含めて、同じ PR でこの表に1行足す。
- 依存の追加・新しいテーブル・`src/` 直下の新しい層は重い判断で、設計メモの承認が要る（skill `start`）。承認の無い PR はフック（`.claude/hooks/checks/design-memo.ts`）が作らせない。
- PR を出す前に、差分で足した処理をこの表・標準機能・既存の依存と比べる（skill `pr` の点検の段）。

### 標準機能の調べ先

| 動く場所 | 調べ先 |
| --- | --- |
| Worker・Durable Objects | Workers の実行環境の API（Web 標準の `fetch`・`URL`・`crypto.subtle`・`Intl`・`structuredClone` など）と、Cloudflare の製品（Queues・Durable Objects の alarm と SQLite・Rate Limiting） |
| API の入口 | Hono に同梱のミドルウェアとヘルパー（バリデーター・Cookie・CORS・JWT など） |
| 画面 | React 19 の API とブラウザの標準（`<dialog>`・`<form>`・`Intl`） |
| スクリプト・フック | Node の標準モジュール（`node:util` の `parseArgs`・`node:fs` など） |
| 言語 | TypeScript と ES の標準（`Map.groupBy`・`toSorted`・`Set` の集合演算など） |

### 間違えやすい分野

ここに当たる処理は、短くても自作の前にライブラリを探す。

日付・タイムゾーン／暗号・署名・トークン（JWS・QR の署名）／認証（ワンタイムコード・セッション）／決済の冪等性と Webhook の署名の検証／乱数（待合室の乱択）／レート制限／再試行とバックオフ／Unicode の正規化／CSV

## 採ったもの（ライブラリ）

| 分野 | 採ったもの | 理由 | 決めた記録 |
| --- | --- | --- | --- |
| Stripe Checkout と通知署名 | Stripe 公式 SDK の Fetch クライアントと Web Crypto による非同期検証 | API の型と生本文・時刻の署名検証を共用する。再送と流量枠は決済口が管理する | #40 |
| API のルーティング | Hono | Workers で動き、ミドルウェアで入口（認証・入力の検査・エラーの形）を1箇所に寄せられる | #3・#5 |
| 入力の検査 | zod | 境界での解析を1箇所に寄せ、型と検査を同じ定義から出す | #3 |
| DB の操作とマイグレーション | Drizzle ORM・drizzle-kit。ドライバは `pg` | `pg` は Hyperdrive が推奨するドライバ。Drizzle は TS の許可値から CHECK を含む SQL を生成・保存できる。Kysely は migration を個別に記述し、直接 SQL と `pg` では適用履歴も別に管理する | #3・#17・#26 |
| 運営スタッフの本人確認 | Cloudflare Access と既存の jose | 設定した発行元の公開鍵でアプリ向け JWT を検証し、本人の ID と操作別の権限を照合する。手元の Bearer は開発とテストの束縛で受ける | #36 |
| トークン（JWS） | jose | Workers の Web Crypto 上で入場 Cookie の署名・検証を行い、鍵の ID・用途・会員・期限を照合できる。チケットは同じライブラリで Ed25519 署名を付け、入場口は公開鍵だけで検証する | #3・#30・#35 |
| 画面 | React・TanStack Router・TanStack Query | 本人ごとに動く画面で SSR の利点が小さい。パスと検索の引数を型で検査し、問い合わせの間隔と再試行を宣言的に書く（[tech-stack.md](tech-stack.md) の2） | #3 |
| 設定・CLI・開発サーバー | `cf` と Cloudflare Vite plugin | 画面と Worker を1つのプロジェクトで手元の workerd に載せる。Wrangler の設定ファイルを持たない。本番ビルドの生成物を同じ CLI の `cf deploy --prebuilt --dry-run` で再ビルド・認証なしに検査できる | #3・#5・#41 |
| 依存の更新と監査 | pnpm の `minimumReleaseAge` と `audit --prod --audit-level high` | 公開直後の版を避けるため週次の更新間隔に合わせて7日待ち、既知の重大な問題は凍結した依存も検査する。[障害時の扱い](../testing.md#依存の更新と監査) | #53 |
| ゲートの所要時間 | Vitest のレポーター・テストのメタデータ・Node の `performance.now()` | ファイルとケースは Vitest の実測を使い、子プロセスだけを別に計時する。端末向けのログの書式に依存しない | #56 |
| テスト | Vitest・`@cloudflare/vitest-plugin`・Vitest のブラウザモード（Playwright） | 層ごとに同じ道具で回せる。Durable Objects・Queues を手元で再現できる | #3・#8・#17 |
| チケットの QR 描画 | qrcode.react | API が署名した文字列を会員の端末内で SVG にする。ブラウザ標準の BarcodeDetector は読み取り用 | #37 |
| 開発中の画面確認 | 固定済みの Playwright に同梱の MCP。ブラウザの所有は作業場所ごとのプロファイルで確認 | 自動テストと同じ Chromium を使い、並行する worktree ごとに起動と終了を分ける | #25 |
| 負荷試験 | 手元の公式 k6 実行ファイル | 到着の速さで負荷を掛ける実行方式（arrival-rate）で「毎秒何人来るか」を再現できる。worktree のポートへ直接接続し、使った版を結果に記録する（[load-test-plan.md](load-test-plan.md)） | #3・#39 |
| lint・整形 | eslint（自前のルール）・oxlint（画面）・prettier | 自前のルールを eslint の形で持てる。Vite+（`vp`）は道具が二重になるので採らない（[architecture.md](architecture.md) の「やらないと決めたこと」） | #5・#8・#17 |
| git のフック | husky・lint-staged | フックをリポジトリで持ち、全員に同じものを入れる | #1・#8 |
| シェルの解析（エージェントのフック） | unbash | 正規表現で区切ると引用符の中で切れて誤って止める。構文として読む | #1・#7 |
| YAML の読み取り（ワークフローの検査） | yaml | ワークフローを構造で検査する | #6 |

## 標準機能へ寄せたもの（自作をやめた）

| 分野 | 寄せた先 | 前の形 | 決めた記録 |
| --- | --- | --- | --- |
| worktree の Docker 資源 | Docker CLI の Compose down とラベルによる絞り込み | Compose ファイルが残っていれば標準の削除を使う。既に無い場合はコンテナの作業場所を Node のファイル操作で照合する。専用のクライアントを追加しても所有の判定は必要 | #72 |
| 手元の復旧演習 | Miniflare の Queues とローカル KV、標準の `fetch` | DLQ の受け手で退避してから ack し、一覧と ID で元のキューへ1件ずつ戻す。再試行は Queues に任せ、配備先に演習用の受け手や障害注入を含めない | #42 |
| 本番のメール配信 | Cloudflare Email Sending の `sendEmail` 束縛 | コード、ログイン成功、購入確認を同じ送信口から送り、許可する送信元を1つに限定する。MIME の組み立てや別の API 鍵が要らない | #54 |
| 販売の観測 | Workers のトレース・構造化ログ・Analytics Engine の束縛 | 状態遷移時の指標だけを固定の列に写す。手元では同じ点を表示し、ログには登録ルートとエラー区分を残す | #38 |
| 定期照合と手動実行 | Workers の Cron Trigger と既存の決済 Queue | 毎分の起動と権限付き手動投入が同じ処理を呼ぶ。対象の抽出は PostgreSQL の ID 順のページングで行い、再配送は Queues に任せる | #34 |
| 決済通知と outbox の再配送 | Cloudflare Queues の個別 ack・retry と DLQ | DB に残した行 ID を送り、処理を完了したメッセージから ack する。DB 記録後の投入失敗も同じ ID で再開できる | #33 |
| 模擬決済の通知署名と再送 | Web Crypto の HMAC と `AbortSignal.timeout` | 生本文と時刻を検証する。p-retry でも受付の有無は判定できないため、未受付と確認できた一時失敗だけ同じキーで1回再送する。Stripe 公式 SDK の署名検証は #40 で扱う | #32 |
| 画面の混雑時の再試行 | Hono クライアントの fetch・AbortSignal | GET と冪等キー付き要求で Retry-After に正のゆらぎを加え、ポーリング・フォームとも同じ入口で待機する。問い合わせの周期は TanStack Query が管理する | #37 |
| 待合室の乱択と境界の写し | Web Crypto の一様乱数・SHA-256、Workers Cache API | 順番と人数の計算は純関数にし、日程の共有情報を拠点で1秒保持する。署名には選定済みの jose を使う | #31 |
| 入場口のオフライン記録 | Node 標準の `node:sqlite` | 読取をディスクに保存して端末内の重複を一意制約で防ぐ。再起動後も同じ読取 ID で同期できる | #35 |
| 仮押さえ・在庫の期限 | Durable Objects の SQLite・`transactionSync`・アラーム | 区画内の期限判定と更新を一緒に確定できる。分割間の自由席は移送 ID と移動元別の累計を保存する | #29 |
| メールのコードと DB セッション | `node:crypto` の一様乱数・HMAC・定数時間比較・ハッシュ、Hono の Cookie、PostgreSQL のトランザクション | Better Auth の Email OTP も比較した。既存の3表でコード消費・初回の会員作成・セッション発行を一度に確定でき、4つの API とハッシュだけを持つ保存形式に合う。ログイン手段を増やすときに再比較する | #26・#27 |
| 認証済み API の流量制限 | Workers の Rate Limiting 束縛 | 会員 ID ごとの大まかな上限は拠点のカウンタで足りる。コード照合の5回は DB で守る | #27 |
| Bot 検証 | `fetch` で Turnstile Siteverify を呼び、対応するホストと操作を照合する | 送信は固定 URL への1回の POST で、専用 SDK は不要 | #27 |
| JST の暦日と現在時刻 | `Intl.DateTimeFormat`・`Date` | 日本時間への変換と日付境界の判定は標準機能で足りる | #26 |
| スクリプトの引数 | `node:util` の `parseArgs`（`strict: true`）を `scripts/lib/args.ts` で包む | `process.argv.includes(...)` の手書き。知らないフラグを黙って捨てる | #1 |
| サンプルの座席投入 | PostgreSQL の `generate_series` と `INSERT … RETURNING` | 座席の生成と日程への紐付けを DB 内で一括処理する | #28 |
| 1ファイルの行数の数え方 | eslint 組み込みの `max-lines` を上限0で走らせて数を受け取る | 数え方を書き写すと、eslint の版が変わったときに食い違う | #5 |

## 自作を続けるもの

| 分野 | 理由 | 見直す合図 | 決めた記録 |
| --- | --- | --- | --- |
| 決済サービスの流量枠 | Rate Limiting は拠点ごとの概算で、Bottleneck の共有には Redis が要る。サービス単位の DO の SQLite ストレージで毎秒のトークンと使用中の枠を一度に保存する | 決済サービスが枠をアカウントや操作ごとに分けるとき | #32・#40 |
| 待合室 | Cloudflare の Waiting Room 製品は Business だと1部屋・来た順だけで JSON の応答が無く、SPA の API の前に置けない。公演ごとの列・開始時刻・購入中の人数との連動は業務の中身（[waiting-room.md](waiting-room.md)） | Enterprise の追加購入をしたら、サイト全体の外側の防壁として前に足す | #3 |
| 行数の上限の台帳 | 組み込みの `max-lines` には、既存の超過を天井にして減る方向にだけ動かす仕組みが無い（数え方は組み込みに任せている） | eslint か lint の道具に、同じ天井の仕組みが入ったとき | #5 |
| 公開の見張り | 自作を続ける。Gitleaks を入れても、作者の判定、手元の語と例示用の例外、差分と投稿本文に共通の伏せ字処理が残る | 鍵の種類が増えて独自の規則に検出漏れが出たら、鍵の検出を分離して再比較する | #47 |
| worktree の管理 | 自作を続ける。作成・削除は Git に任せる。Worktrunk のフックでも、issue の重複防止、ポートの割当、プロセスと Docker 資源の持ち主の照合は必要 | 作業場所の準備と片づけを共通のフックで安全に賄えるようになったとき、または Git 操作の不具合が繰り返すとき | #47 |
