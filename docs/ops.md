# 販売障害からの復旧

[通知条件](design/scaling-and-failures.md#通知を出す条件)に達したら、発生時刻、対象環境、日程、注文、直前の変更、キューの滞留を記録する。二重販売の疑い、確定の停止、原因不明の障害では、まず[販売を止める](#販売を止める)。証跡は権限を限定した場所に残す。公開の issue や PR に実際の ID・ログ・資格情報を載せない。

| 症状 | 次にすること |
| --- | --- |
| 再試行を使い切った | [DLQ から元のキューへ1件戻す](#dlq-から元のキューへ1件戻す) |
| 通知を受け取れない、未決着や未配信が続く | [照合を手で1回流す](#照合を手で1回流す) |
| 発券と在庫が合わない | [在庫を突き合わせる](#在庫を突き合わせる) |
| DB を以前の時点へ戻した | [時点復元後に揃える](#時点復元後に揃える) |
| 原因を除いた | [販売を再開する](#販売を再開する) |

## 宛先を確かめる

**以下のシェルコマンドはすべて手元用。** `pnpm ops` は [worktree](worktree.md) の割当ポート、Compose がループバックに公開した PostgreSQL、`cloudflare.config.ts` の `ENVIRONMENTS` で演習を許した development の Worker とキューを使う。接続時にその組を照合してから認証する。任意の URL・リダイレクト・通常の開発サーバー・負荷試験との併用は受け付けない。変更するコマンドは既定で下見。対象と操作を読み、同じ引数に `--apply` を足す。エラーや時間切れは判定不能として扱い、0件と読み替えない。

**配備先では権限を持つ人が操作する。** [資源の照合](deploy.md#環境ごとに資源を準備する)に従い、対象リビジョンの mode、アカウント、Worker、Hyperdrive の接続先、DO 名前空間、決済サービスの環境、通常キューと DLQ の対応を突き合わせる。1つでも不明なら変更しない。日程の操作は Access を通した[運営 API](design/api.md#運営)を使う。以下の日程操作は `/api/staff/performances/{performanceId}` からの相対パスで示す。POST は同一オリジンの JSON とし、操作ごとに UUID の `Idempotency-Key` を発行して記録する。

### 手元の準備

他の演習や負荷試験のデータが入っていない専用の worktree で、同じ作業場所の端末を2つ開く。端末 A で初回の準備をする。

```sh
docker compose up -d --wait
pnpm ops setup
DB_ADDRESS=$(docker compose port postgres 5432) && PGPORT=${DB_ADDRESS##*:} pnpm db:migrate
pnpm ops setup --apply
```

`setup` は `scratch/ops/` に演習用の運営スタッフのトークンと Worker 設定を作る。上書きはしない。値を表示・共有しない。演習では模擬決済とTurnstile の模擬応答を使い、入場口の端末や QR 署名鍵は登録しない。既存の開発用 secret ファイルが優先されて認証に失敗する場合は、設定の混在を解消するまで止める。

端末 A で次を実行し、演習の間は起動しておく。再開時は同じ設定を使う。通常の開発サーバーに演習設定を引き継がせないようサブシェルで読む。

```sh
(set -a; . ./scratch/ops/worker.env; pnpm dev)
```

端末 B で `pnpm ops dlq` を実行する。表示される `mode`、`port`、`worker`、`database`、`dbPort`、`queues` を確認する。初回は一覧が `[]`。終了時は端末 A で Ctrl-C を押し、この演習で起動した DB だけを `docker compose stop postgres` で止める。未復旧の間は DB・開発用ストレージ・設定を消さない。

## DLQ から元のキューへ1件戻す

決済の DLQ は `<Worker名>-payment-events-dlq`、outbox の DLQ は `<Worker名>-outbox-dlq`。送信先はそれぞれ末尾の `-dlq` を外したキュー。DB 障害や配信先障害、メッセージ形式の不一致を先に解消する。再配送を試す前に、対象の注文、決済通知または配信行が同じ環境に存在することを確認する。

### 手元で失敗から発券まで試す

端末 B で実行する。`drill` は毎回、新しい日程と会員を作り、待合室から指定席1枚の注文へ進む。この仮押さえに対応する最初の決済通知だけ、消費者の DB 接続を失敗させる。演習は1件ずつ配送し、初回と再試行1回の失敗で Miniflare が DLQ に転送する。演習専用の受け手は、元のキュー名と本文をローカル KV に保存してから ack する。通常環境の再試行上限は10回。

```sh
pnpm ops drill
pnpm ops drill --apply
pnpm ops dlq
```

`DLQ 到着` に `queue: 'payments'`、`id`、`orderId`、`performance`、`status: 'pending_payment'`、`tickets: 0` が出る。次の3つの値をその出力から置き換える。照合で先に決着した場合や仮押さえの期限を過ぎた場合は成功とみなさず、その注文の決着を調べてから新しい演習を始める。再投入前に手動照合は流さない。

```sh
MESSAGE='表示された id'
ORDER='表示された orderId'
PERFORMANCE='表示された performance'
pnpm ops order --order "$ORDER"
pnpm ops replay --queue payments --id "$MESSAGE"
pnpm ops replay --queue payments --id "$MESSAGE" --apply
pnpm ops dlq
pnpm ops order --order "$ORDER"
pnpm ops compare --performance "$PERFORMANCE"
```

`replay` は退避先の ID とキューの組を確認し、実行時に元のキュー名・本文の型を検査する。outbox では `--queue outbox` を使う。送信に失敗すれば退避分は残る。送信に成功してからその1件を消す。応答が消えたら一覧と注文を再確認し、退避分が残っている場合だけ同じ組でやり直す。別の ID を推測して送らない。

**成功判定**　対象の ID が一覧から消え、同じ `orderId` が `confirmed`、`tickets: 1` になる。`compare` で `confirmedOrders: 1`、`issuedTickets: 1`、指定席の3種類の差と `generalMismatch` がすべて0になる。非同期なので数秒おいて `order` と `compare` を再読する。投入の受付だけでは完了にしない。再び DLQ に入る、返金に進む、または未決着が続く場合は繰り返し投入せず、失敗ログと決済結果を確認する。

### 配備先での再配送

1. [DLQ](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/) の滞留と既存の受け手を確認する。演習用の退避先は配備しない。権限のある [pull consumer](https://developers.cloudflare.com/queues/configuration/pull-consumers/) で対象の DLQ から1件取り出す。別の受け手と取り合わない。受け手の設定が必要なら対象を再確認してから人が行う。
2. 元の処理と DB の行を照合する。決済側は `paymentMessage`、outbox 側は `{ "outboxId": "配信行の UUID" }`。不明な本文は送らず、ack もしない。形式・ID を維持し、取り出し時のメタデータを除いた本文を元のキューへ送る。
3. 送信成功を確認してから、その取り出しの lease に対してだけ ack する。失敗時は retry するか lease の期限を待つ。応答不明なら重複し得るので、先に注文、発券数、返金、`outbox.sent_at` を再確認する。全件削除はしない。対象の処理が決着し、DLQ が再増加しないことを見て次の1件へ進む。

## 照合を手で1回流す

通知の欠落、期限超過、未配信の outbox、指定席の差があるときに使う。**対象は環境内の全日程**。取消・返金・通知も進むので、DB の復元中や確定を止めている間は投入しない。

```sh
pnpm ops reconcile
pnpm ops reconcile --apply
pnpm ops order --order "$ORDER"
pnpm ops compare --performance "$PERFORMANCE"
pnpm ops dlq
```

配備先では送信権限のある人が決済キューへ `{"operation":"reconcile"}` を1件送る。毎分の起動と同じ入口から、注文・未送信 outbox・指定席のある日程を各25件ずつ列挙する。[照合の対象と遷移](design/state-machines.md#毎分の照合と返金)に従い、期限まで2分を超える `pending_payment` はまだ対象外。`reconciling` や決済の照会不能を未入金と決めつけない。

受付後、対象注文の確定と発券、未決済の解消、または返金完了を確認する。未送信行が減り、`order_reconciliation_pending`、`seat_inventory_mismatch`、DLQ の滞留が続いていないことも見る。起動単位の完了記録はない。失敗したら原因を直し、既存の配送と毎分の起動を確認してから必要な場合だけ同じ操作をやり直す。

## 販売を止める

対象日程の UUID を `PERFORMANCE` に入れる。手元では `drill` で作った日程を使える。

```sh
pnpm ops pause --performance "$PERFORMANCE"
pnpm ops pause --performance "$PERFORMANCE" --apply
pnpm ops compare --performance "$PERFORMANCE"
```

配備先では `POST /pause` に送る本文を `{"reason":"incident"}` とする。販売期間中に使う。204 の後に `GET /inventory` で `status: paused`、`pauseApplied: true`、DB と待合室の版の一致を確認する。停止中も会員は並べる。新規入場と新しい購入開始は止まるが、購入中の会員の決済・発券・返金は進む。

停止・写し直し・再開では CLI が変更前に再試行用のキーを表示する。503 や応答消失時は先に `compare` で状態を読み、同じ操作・入力を再送するときは `--key "$KEY"` にそのキーを指定する。販売状態の変更が DB にだけ反映された場合は未配信の `sale-status` を照合で回復する。409 なら版、販売期間、進行中の操作を確認し、逆の操作は送らない。422 ならキーと入力の組を見直す。

## 在庫を突き合わせる

`pnpm ops compare --performance "$PERFORMANCE"` または配備先の `GET /inventory` で読む。販売中は処理の途中が見えるので、差が続くなら販売を止めて再読する。

| 確認項目 | 写し直す前の条件 |
| --- | --- |
| `status`、`appliedStatus`、`revision`、`appliedRevision`、`pauseApplied` | DB と待合室が同じ停止状態・版で全区画が停止済み。`paused` または `closed` で `pauseApplied: true` |
| `occupied`、`held` | 予約・入場・購入中の枠と仮押さえ枚数がともに0 |
| `openOrders`、`unsettledPayments` | 決済待ち・照合中・返金待ちの注文、および確定や返金に進んでいない成功決済がともに0 |
| `pendingChanges` | 販売変更と返金後の在庫解放の未配信が0 |
| `onlyInventory`、`onlyTickets`、`differentOwner` | 指定席の DO だけ、発券だけ、会員または仮押さえの対応違い。再読して同じ差が続くものを数える |
| `generalMismatch` | 自由席の有効・使用済み枚数、DB 販売数、定員、分割の販売数・容量合計を比較する。0以外は再開禁止 |

### 指定席を写し直す

1. 販売を止めたまま、購入・確定・返金を決着させる。必要な再配送と照合を先に終える。担当者間で返金や再開を保留し、対象の日程に届く通知・キュー・実行中の消費者に確定処理が残っていないことを確かめる。配備先では対象に書き込む経路を止め、実行中の処理が終わるのを待つ。件数だけでは遅れて届く通知を検出できない。
2. 再度突き合わせ、`canRestore: true` と、DB の有効・使用済みチケットを正としてよいことの両方を確認する。判定不能、未決着、版違いなら中断する。自由席だけに差がある場合は指定席を写さない。
3. 下記のコマンドを実行する。配備先では`POST /restore` の本文に確認した版番号を入れる（版が1なら `{"revision":1}`）。待合室が停止状態と処理件数を再確認し、指定席を区画単位で置き換える。未確定の仮押さえは解放される。`restore_requested` は依頼の監査記録であり、完了は204と再確認で判断する。

```sh
pnpm ops restore --performance "$PERFORMANCE"
pnpm ops restore --performance "$PERFORMANCE" --apply
pnpm ops compare --performance "$PERFORMANCE"
```

中断したら停止を保ち、原因と版を確認して同じキーで全区画を最初からやり直す。完了済みの同じ依頼は再適用されない。指定席の3つの差がすべて0になり、発券数が変わっていないことを確かめる。自由席の移送履歴は DB の販売数から復元できない。`generalMismatch` が残る場合は分割の移動元・先の累計と販売記録を照合し、整合性が確認できるまで再開しない。推測で分割を初期化しない。

## 時点復元後に揃える

配備先で PostgreSQL を時点復元（PITR）する担当者が行う。手元のコマンドは DB の復元や配備先の切り替えを行わない。

1. 対象を記録し販売を停止する。購入、運営変更、Webhook、入場同期、Cron、キューの消費など DB に書く経路を隔離し、実行中の処理の終了を確認する。再配信に必要な通知、キューと DLQ、端末の未同期記録、変更前の DB と DO の状態を保全する。
2. 破損前の復元点とタイムゾーンを確認し、別の DB に復元する。スキーマと Worker の互換性、接続先とアプリ用ロールを確認する。元の DB は照合と切り戻しのため残す。復元した DB の販売状態が古くても会員からの書き込みを開けない。
3. 復元点以降の入金・取消・返金を決済サービスの取引と、発券・無効化・入場を保全した記録と照合する。注文・決済・返金・チケット・読取の元の ID と金額を使い、重複課金、二重発券、使用済み券の復活を防ぐ。元の行が失われた通知は対応を特定するまで流さない。監査ログだけでは全変更を復元できない。
4. 隔離を維持したまま接続先を合わせ、日程ごとに待合室の状態・版と DB の `saleRevision` を調べる。待合室は反映済み以下の版を無視する。復元で版が戻っていれば、保全した販売操作の順序と未配信行を照合し、正しい版の停止が全区画に反映されるまで止める。版を推測して上げない。
5. 必要な配送だけを順に再開して未決着を解消する。再び確定処理を止め、[在庫を突き合わせる](#在庫を突き合わせる)。指定席を DB から写し直し、自由席も確認する。失敗や不明点があれば隔離を保ち、復元点と証跡の照合に戻る。古い DB と新しい DB を同時に書き込み先にしない。
6. 配送、照合、入場同期を順に戻し、遅れて届いた処理が決着してからもう一度全日程を確認する。再開条件を満たした日程だけ販売を戻す。

## 販売を再開する

原因を解消し、停止前後の決済・発券・返金が一致し、DLQ と未反映処理が解消したことを確認する。`compare` で `canResume: true` が必要。停止反映済み、処理中の件数がすべて0、指定席・自由席の差もすべて0が条件。`closed` は再開できない。配備先では同じ条件を人が確認してから`POST /resume` で `{}` を送る。

```sh
pnpm ops resume --performance "$PERFORMANCE"
pnpm ops resume --performance "$PERFORMANCE" --apply
pnpm ops compare --performance "$PERFORMANCE"
```

`status` と `appliedStatus` が `on_sale` になり、版が一致することを確認する。再開後は待合室の進み、確定の遅れ、DLQ、未決着、在庫の差を監視する。異常が再発したら再び販売を止める。
