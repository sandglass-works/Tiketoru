# このリポジトリのルール

このリポジトリは public。コード・コミット（メッセージ・作者）・ブランチ名・issue・PR・コメントに書いたものは誰でも読め、履歴から消せない。

Tiketoru は、販売開始の瞬間にアクセスが集中する公演のチケットを、二重販売なく売るための販売システム。
Cloudflare の上で動かす前提で作り、全体を手元で動かして確かめられるようにする。構成と選んだ理由は設計の資料（`docs/`）で決める。

ここには毎ターン効かせる決定だけを置く。手順は `.claude/skills/`、触る場所ごとの規約は `.claude/rules/`、理由は `docs/`。置き場に迷ったら skill `claude-config`。規約を足すときは、先に破ったら落ちるテストを書く。

## 公開してよいもの・いけないもの

- 書かない: 実在の氏名・会社名・メールアドレス・電話番号・住所、作者の経歴・勤務先・このリポジトリを作る目的や事情、作業環境の名前・メールアドレス・絶対パス・フォルダ構成・フォルダ名、非公開のリポジトリ名、アカウント ID・資源の ID・サブドメイン。例はダミー（`test@example.com`・`山田太郎`）にする。
- コミットしない: API キー・トークン・パスワード・`.env*`・`.dev.vars*`。秘密のファイルは読まず、値の例は `.env.example` にダミーで書く。
- 画面の撮影・動画・ログは、タブ・通知・個人情報・手元のパスが写っていれば伏せてから載せる。
- git のフック（pre-commit・commit-msg・pre-push）と、gh で GitHub へ書き込む前のエージェントのフックが止める。止まったら言い換える。`--no-verify`・`HUSKY=0` で飛ばさない。
- gh 以外で issue・PR・コメントを書くときは、先に `pnpm -s guard text < <本文のファイル>` で確かめる。
- 迷ったら書かない側に倒す。基準・見張りの範囲・漏れたときの手順は `docs/public-repo.md`。

## コードの置き場と決まり

- `src/` の層の地図（上から 入口 `worker`・`web` → `durable` → `db`・`payments` → `domain` → `lib`）に従う。下から上の import・循環・地図に無い置き場は `tests/layers.test.ts`・`tests/import-cycles.test.ts` が落とす。画面（`src/web`）は `domain`・`lib` と、`worker` の型（`import type`）だけを読む。地図と理由は `docs/design/architecture.md`。
- 同じ判断は1箇所で決める。3箇所目では必ず括り出す。寄せ先: 暦日・タイムゾーンと現在時刻は `src/lib/time.ts`／区分値の許可値は `src/domain/statuses.ts`、判定は `isAllowed`（`src/lib/collections.ts`）／環境の差は `cloudflare.config.ts` の `ENVIRONMENTS`／外部の呼び出しは口1つ（決済は `src/payments/` の `PaymentProvider`）。まだ無い寄せ先は、使う最初の段で作る（表は `docs/design/architecture.md`）。
- 型は `tsconfig.base.json` の厳格な設定から緩めない。`!` で黙らせず、無ければ理由つきで throw する。1ファイルはコメント・空行を除いて400行まで（eslint）。スクリプトの引数は `scripts/lib/args.ts` で読む。テストの層は拡張子で決める（`docs/testing.md`）。

## 呼び名

| 呼び名 | 誰か |
| --- | --- |
| 会員 | ログインしてチケットを買う人 |
| 運営スタッフ | 公演の登録・販売の一時停止と再開・返金をする人 |
| 入場口の端末 | 入場口で QR を確かめる端末（人ではなく端末として認証する） |

「管理者」「ユーザー」とだけ書かない。

## 進め方

- 作業は GitHub の issue から、issue ごとの worktree で始める（skill `start`）。本体のクローンは `main` のまま置く。TODO・残課題はコードや docs に書かず issue にする。
- `.git` は共有なので `git stash`・`git config` の書き込みをしない。片づけは自分の分だけ（`pkill`・`killall` は使わず、dev サーバーは `pnpm dev:stop`、worktree は `pnpm wt:rm`）。
- サブエージェント・Codex に出すのは、広く読んで結論だけ要る調査と、差分で検算できる機械作業だけ。出す前に skill `delegate`。
- 決まり・進め方はリポジトリに書く。手元のメモリに置くのは、このマシン限定のことと public に書けないことだけ。
- 理由と手順は `docs/README.md` の索引から。

## ブランチと PR

- GitHub Flow。ブランチは `<種類>/<issue 番号>-<英小文字の短い名前>`（種類は `feat`・`fix`・`chore`・`docs`・`refactor`・`test`）。`origin/main` から切り、PR で `main` へ squash で入れる。
- 変更を終えたらコミットし、追加の指示を待たずに PR を出す（skill `pr`）。品質ゲート `pnpm gate` は push の前に git のフックが回し、CI の必須の検査 `quality-gate` も同じものを回す。
- マージは人が押す。エージェントは PR の URL を渡して止まる（フックが止める）。
- コミットメッセージ・PR・issue は日本語で書く。

## git と GitHub の操作

- コミットの名前・メールと push 先のアカウントは、このマシンのフォルダ別の設定で決まっている。remote を書き換えない。
- `gh`・`git push` は、このフォルダ（中の worktree を含む）で起動したシェルで、外のフォルダへ `cd` せずに実行する。

## 触る場所で出し分けている規約

開いた・書いたファイルに合わせて `.claude/rules/` から載る。先回りして読まない。

- `web`: 画面（参考にするデザインシステム）
- `agent-tooling`: フック・権限・skill・Codex への写し
- `workflows`: GitHub Actions・PR テンプレート
