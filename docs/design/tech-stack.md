# 技術の選定と理由

初期の技術案は「Go の API・PostgreSQL・Redis・AWS（ECS・RDS・ElastiCache・SQS）、前に Cloudflare」だった。
Cloudflare を前提に、チケット販売の要件（集中・二重販売の防止・決済の整合性）から1つずつ見直した結果がこの表。

## 結論

| 層 | 選んだもの | 初期案から変えた点 |
| --- | --- | --- |
| 画面 | React＋Vite の SPA。Workers Static Assets で配る | 変えない |
| API | TypeScript。Workers の上で Hono | Go（ECS／Containers）をやめた |
| 先着の判定・待合室・流量 | Durable Objects（SQLite の保存） | Redis をやめた |
| 売れた事実と金額の正本 | PostgreSQL（マネージドの HA 構成）。Hyperdrive 経由 | 変えない（つなぎ方を Hyperdrive にした） |
| 後続の処理 | Cloudflare Queues（DLQ つき） | SQS・Kafka をやめた |
| 待合室 | Durable Objects で自前 | Waiting Room 製品は Business では SPA の API の前に置けない |
| Bot・DDoS | Cloudflare の WAF・DDoS 対策・Bot 対策・Turnstile | 変えない |
| 設定・CLI | `cloudflare.config.ts` と `cf` CLI。Cloudflare Vite plugin で画面と API を1つのプロジェクトに | Wrangler の設定ファイルを作らない |
| 負荷試験 | k6 | 変えない |

## 初期案の論点への答え

### 1. Go と Rust のどちらか

どちらも使わない。TypeScript で Workers に載せる。

- 集中に強いかどうかは、言語ではなく「どこで受けて、どこで絞るか」で決まる。Workers は台数を持たずに要求の数だけ横に広がり、待合室が下流へ流す量を決めるので、言語の処理速度は上限にならない。上限になるのは Durable Objects 1つあたりの処理量と PostgreSQL への書き込みで、これは言語を変えても同じ。
- Go を Cloudflare で動かすなら Containers になる。インスタンスが新しく立ち上がるたびに数秒の起動を待ち（集中に合わせて台数を増やす瞬間に起きやすい）、台数の見積もりを自分で持つことになる。Containers は Durable Object 経由で呼ぶので、待合室と仮押さえの Durable Objects（TypeScript）は残り、2言語と1段多い経路になる。
- Rust は Workers で動くが、Cloudflare Vite plugin の外のビルドになり、Durable Objects と Queues の SDK も TypeScript より後追いになる。CPU を多く使う処理（席の自動割り当ての探索など）が出てきたら、その部分だけ WebAssembly にする余地は残す。

### 2. React＋Vite でよいか

よい。画面はほぼすべてが本人ごとに動く（待合室・空席・決済の状態）ので、SSR の利点が小さい。静的ファイルとして拠点から配れば、集中のときも画面の配信は負荷にならない。

| 部品 | 選んだもの | 理由 |
| --- | --- | --- |
| ルーティング | TanStack Router | パスと検索の引数が型で検査される。SPA 専用で、サーバーの機能を持ち込まない |
| サーバーの状態 | TanStack Query | 待合室の問い合わせ（サーバーが決める間隔）・注文の状態の問い合わせ・再試行を宣言的に書ける |
| 配信 | Workers Static Assets（`notFoundHandling: "single-page-application"`） | API と同じ Worker・同じオリジン。CORS が要らない |

### 3. PostgreSQL と Redis の構成

PostgreSQL は残し、Redis は置かない。

- Redis に持たせる予定だった役割（一時的な在庫のロック・仮押さえ・待合室・レート制限）は、Durable Objects が受け持つ。Durable Objects は1つの中の処理が1件ずつ順に進み、書いた内容は保存されてから応答が返るので、Redis のロック（期限切れ・取り違え・フェイルオーバーで消える）より取り合いの判定が単純で強い。
- Cloudflare にはマネージドの Redis が無く、外の Redis を Workers から呼ぶと、拠点からの往復が毎回かかる。
- PostgreSQL は「売れた事実と金額」の正本。制約（一意・CHECK・条件付き更新）が最後の砦になり、公演をまたぐ集計・会計・照合を SQL で書ける。

### 4. AWS と Cloudflare をどこまで使うか

計算はすべて Cloudflare、外に置くのはマネージドの PostgreSQL だけ。

- PostgreSQL は東京のリージョンに、同期レプリカと自動フェイルオーバーのある製品を置く（Amazon Aurora PostgreSQL・Neon・Cloud SQL など。Hyperdrive は PostgreSQL の通信で話すので、製品を選んでも設計は変わらない）。
- ECS・ElastiCache・SQS を持たないので、VPC・台数・パッチの運用が無い。

### 5. Cloudflare だけの構成は現実的か

DB 以外は現実的。DB を D1 や Durable Objects に寄せることはしない。

- D1 は1つの DB の書き込みが1か所で順に進む SQLite で、販売の集中の書き込みと、公演をまたぐ集計・会計の両方を1つに載せるのに向かない。
- Durable Objects の SQLite に全部を持たせると、公演をまたぐ照会（会員の購入履歴・売上の集計）が DO の数だけの問い合わせになる。
- 公演ごとの「取り合い」は Durable Objects、全体の「記録」は PostgreSQL と分けるのが、Cloudflare の得意なところだけを使う形。

### 6. 待合室をどう作るか

Durable Objects で公演ごとに自前で作る。Waiting Room 製品は Business だと来た順だけで JSON の応答が無く、SPA の API の前に置くと呼び出しに HTML の待機画面が返る。Enterprise の追加購入をしたら外側の防壁に足せる。理由と設計は [waiting-room.md](waiting-room.md)。

### 7. Kafka・SQS・Cloudflare Queues のどれか

Cloudflare Queues。

- 要るのは「決済の通知・発券・メール・返金を、失敗しても再試行して最後まで進める」こと。少なくとも1回は届き、再試行と DLQ があれば足りる。
- Kafka の強み（長期の保持・読み直し・分割ごとの順序）を使う処理が無い。分析は Workers Analytics Engine とログの転送で足りる。
- Queues は順序を保証しないので、消費者は順番に依らない形にする（状態の遷移を条件付き更新にし、古い通知は条件に合わず何も起きない）。

### 8. 座席の排他制御

区画ごとの Durable Object（`SeatSection`）が席の仮押さえを1件ずつ順に判定し、PostgreSQL の部分一意制約が最後の砦になる。
期限切れと確定の競り合いも同じ Durable Object の中で順に決まる。詳しくは [data-model.md](data-model.md) と [state-machines.md](state-machines.md)。

### 9. 大量アクセス時の DB のボトルネックをどう避けるか

PostgreSQL に届く量を、来た人数ではなく入場の速さで決まるようにする。

| 要求 | PostgreSQL に届くか |
| --- | --- |
| 画面・公演の情報 | 届かない（拠点のキャッシュ） |
| 待合室の参加・問い合わせ | 届かない（Durable Objects とキャッシュ） |
| 空席の一覧・仮押さえ | 届かない（Durable Objects） |
| 注文を作る・確定する | 届く。毎秒の入場数（200）以下 |
| 本人の注文とチケットの一覧 | 届く。主キーで引く読み取りだけ |

接続は Hyperdrive がまとめるので、Worker の数が増えても DB への接続は増えない。Hyperdrive のクエリのキャッシュは切る（読み取りの結果を最長 60 秒持ち、書き込みでは消えないので、注文の状態が古く見える）。誰に返しても同じ公演の情報は、API の応答を拠点でキャッシュする。

### 10. 費用と性能のバランス

料金は判断の軸にしないが、費用が増える場所は分かっている。

- 待合室の問い合わせの間隔: 待っている人の数×頻度で Workers の要求数が増える。先頭から遠い人ほど間隔を空ける。
- Durable Objects の実行時間: 待っている間の問い合わせを Durable Objects に届けない形にしてある。
- PostgreSQL: 入場の速さで大きさが決まる。到着の人数では決まらない。

## 使う主なライブラリ

| 用途 | ライブラリ |
| --- | --- |
| API のルーティング | Hono |
| 入力の検査 | zod |
| DB の操作とマイグレーション | Drizzle ORM と drizzle-kit。ドライバは `pg`（Hyperdrive が推奨するもの） |
| トークン（JWS） | jose |
| 画面 | React・TanStack Router・TanStack Query |
| テスト | Vitest と `@cloudflare/vitest-plugin`（`cloudflare.config.ts` を読み、Durable Objects・Queues・流量の上限を手元で再現する）・k6 |

選定の候補の比較と、自作にしたものの理由は、実装の段で選定の台帳に残す（#24）。
