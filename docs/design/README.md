# 設計資料

販売開始の瞬間に数万人が来ても落ちずに全員へ結果を返し、同じ席を二度売らない。そのための設計。

## 要点

- **来た人を全員サーバーへ通さない。** 画面は拠点から配り、待合室が下流（座席・DB・決済）の受けられる速さで購入画面へ入れる。待っている間の問い合わせは Workers とキャッシュが答え、Durable Objects にも DB にも届かない。
- **取り合いは Durable Objects の中で順に決める。** 席の区画ごとの Durable Object が仮押さえを1件ずつ判定するので、ロックを持たずに必ず1人だけが勝つ。
- **売れた事実の正本は PostgreSQL。** 一意制約と条件付き更新が最後の砦。届く書き込みは入場の速さ以下に抑えられている。
- **決済と確定を1本の同期処理にしない。** 決済の通知を Queues で受け、各段を冪等にして、途中で落ちても再配送で最後まで進める。期限と照合で、支払われた注文は必ずチケットか返金になる。

## 資料

| 資料 | 中身 |
| --- | --- |
| [assumptions.md](assumptions.md) | 前提。確定していること・数字の仮定・未確定で設計が変わるもの |
| [architecture.md](architecture.md) | 全体の構成・責務の分担・環境とデプロイ・ディレクトリと層の地図・同じ判断の寄せ先 |
| [tech-stack.md](tech-stack.md) | 技術の選定と理由（初期案の論点への答え） |
| [choices.md](choices.md) | 選定の台帳。分野ごとに採ったもの・標準機能へ寄せたもの・自作を続けるもの。汎用の処理を書く前に引く |
| [data-model.md](data-model.md) | データの置き場・不変条件と守る仕組み・ER 図・Durable Objects の持ち物 |
| [state-machines.md](state-machines.md) | 注文・決済・席・整理券の状態遷移、確定の手順、際どい場面 |
| [waiting-room.md](waiting-room.md) | 待合室の順番・入場の速さ・トークン・規模の見積もり |
| [api.md](api.md) | API の共通の決まりとエンドポイント |
| [security.md](security.md) | 脅威と対策・秘密と鍵・個人情報 |
| [scaling-and-failures.md](scaling-and-failures.md) | 部品ごとの上限と設計上の負荷・障害のときの振る舞いと戻し方・観測 |
| [load-test-plan.md](load-test-plan.md) | 負荷試験のシナリオ・測るもの・合格の条件（整合性の検査つき） |
