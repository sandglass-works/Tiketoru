# タスクごとの git worktree

同じマシンで複数のエージェントのセッション（Claude Code・Codex・サブエージェント）を並べると、ブランチ・依存・秘密のファイル・待受ポート・手元の D1 の状態・git のフックを取り合う。作業場所を issue ごとの worktree に分け、作るときにその作業場所の分を揃え、マージされたら片づける。

決定（worktree で始める・本体は `main` のまま・`git stash` と `git config` の書き込みをしない・片づけは自分の分だけ）は `CLAUDE.md`、着手の手順は skill `start`、仕組みは `scripts/worktree/`。

## 叩き方

| コマンド | すること |
| --- | --- |
| `EnterWorktree`（Claude Code）に `name` | 作って入る。`WorktreeCreate` フックが `pnpm wt:new` と同じものを流す |
| `pnpm wt:new <名前>` | 作って用意し、stdout にパスだけを出す（Codex と手で作るとき） |
| `pnpm wt:setup [<パス>]` | 用意だけやり直す（冪等） |
| `pnpm wt:rm <パス\|名前>` | 1本消す（`ExitWorktree` で消すと `WorktreeRemove` フックが同じものを流す） |
| `pnpm wt:prune [--dry-run]` | マージ済みの worktree・ブランチと削除済み worktree の Docker 資源を片づける。`--dry-run` で候補を確認する |
| `pnpm dev` / `pnpm dev:stop` | その作業場所の dev サーバーを起動する／止める |

名前は `<種類>-<番号>-<英小文字の短い名前>` → ブランチ `<種類>/<番号>-…`（置き場 `.claude/worktrees/<番号>-…`）。`<番号>` だけなら既にあるブランチへ入り直す。種類の無い `<番号>-…` は止める。番号の無い名前（サブエージェントの自動名）は `wt/<名前>` を呼んだ側の HEAD から切る。

## 作るときに揃えるもの

| もの | どう分けるか | 分けないと |
| --- | --- | --- |
| ブランチ | `origin/main` から上流を付けずに切る。同じ issue 番号を持つ worktree があれば作らない | 素の `git push` で `main` へ押し込む／同じ issue を2か所で直す |
| 依存 | `pnpm install --frozen-lockfile`（ストアは共有なので2本目から数秒） | 古い依存のまま検査が通る・落ちる |
| git のフック | husky の `core.hooksPath`（`.husky/_`）は相対パスで worktree ごとに解決される。install の `prepare` が作った `.husky/_/pre-push` があることを確かめ、無ければ失敗にする | push 前の品質ゲートが黙って飛ばされる |
| 秘密のファイル | メインの `.dev.vars*`・`.env*`（雛形は除く）を写す。既にあれば触らない。値は出さない | フックが読み書きを止めているので、エージェントは自分で用意できない |
| 待受ポート | `5200〜5299` から、他の worktree の `.dev-port` に無く listen されていないものを `.dev-port` に書く。`vite.config.ts` が読み、`strictPort` で起動する。埋まっていれば失敗 | 2つの dev サーバーが取り合う。空きへずれると、エージェントが別の作業場所の画面を確かめる |
| 手元の D1・KV など | 何もしない。`cf dev` の状態は作業場所の頂点の `.cloudflare/state/` に置かれ、worktree ごとに分かれる | — |
| Node の版 | 何もしない。`devEngines.runtime` で install が入れる | — |

メインの作業場所は `.dev-port` を持たず、Vite の既定（5173）で起動する。

## ブラウザで画面を確かめる

`pnpm browser:install` で Chromium の headless shell を用意する。Claude Code と Codex は、作業場所のプロジェクト設定から同じ `playwright` を起動する。接続先は `pnpm mcp:setup --dry-run` が示す localhost のポートだけ。通常の開始で設定を自動生成し、`pnpm mcp:setup` でも準備し直せる。ユーザースコープへの登録は不要。既に開いていたセッションは、対象の worktree でプロジェクトの MCP に接続し直す。

Claude Code は、信頼済みのリポジトリでプロジェクト設定の `enabledMcpjsonServers` に挙げた `playwright` を承認する。worktree の信頼は本体のクローンを基準にする。各 worktree で `claude mcp get playwright` を実行し、`Scope: Project config`、`Status: ✔ Connected` と引数の `scripts/browser/cli.ts` を確かめる。[Claude Code の MCP 承認と信頼](https://code.claude.com/docs/en/mcp#project-server-approvals-and-workspace-trust)・[worktree の信頼の範囲](https://code.claude.com/docs/en/permissions#project-allow-rules-and-workspace-trust)

`scratch/playwright/profile/` にこの worktree 専用の永続プロファイルを置く。画像は `screenshots/`、MCP の出力は `.playwright-mcp/` に置く。いずれも gitignore 済み。手元の画面確認の手順は skill `verify-ui`、テストの時刻帯は [testing.md](testing.md)。

保存・確定を通すときは、空きポートのある worktree で Docker を起動して `pnpm ui:dev` を実行する。専用の PostgreSQL コンテナにサンプル公演を投入し、発券用の一時鍵と永続化しない Worker を使う。確認後は `browser_close` で閉じ、同じ worktree で `pnpm dev:stop` を実行する。起動時に取得したコンテナ ID の DB と今回の Worker の状態が破棄される。次の起動では初期データに戻る。通常の `pnpm dev` の DB は停止しても元に戻らない。

Stop フックは Playwright の操作で購入画面や保存ボタンを確認し、ログインやキャンセルなどの操作だけで成功表示が見えなかったとき、ターンの終わりに一度だけ知らせる。通知は作業場所とセッションごとに分ける。画面の読み取りだけなら知らせない。判定用の印には入力内容や応答本文を残さない。

| 操作 | どこまで閉じるか |
| --- | --- |
| `browser_close` | その接続で開いたブラウザを閉じる。人が先に起動していた dev サーバーを使ったときはここまで |
| Stop フック | 同じセッションで開いたブラウザが15分使われていないとき、自分の dev サーバーが10分以上残っているときに、それぞれ1回片づけを促す |
| `pnpm mcp:reap --dry-run` / `pnpm mcp:reap` | このプロファイルで30分以上開いているブラウザの PID を表示する／止める |
| `pnpm dev:stop` | この作業場所のブラウザの終了を確かめ、所有する dev サーバーを止める。MCP は次の画面確認にも使える |
| `pnpm wt:rm <名前>` | 削除対象のプロジェクト専用 MCP・ブラウザ・dev サーバーを止めた後、既存の使用中・変更の検査を通して worktree を消す |

## 片づけ

### 1本消す（`wt:rm`）

1. このリポジトリに登録された worktree か確かめる。メイン、別のリポジトリ、ロック中の worktree は残す。
2. その作業場所専用の MCP とブラウザ、dev サーバーを止める。中でまだプロセスが動いていれば PID を出して残す。未コミットの変更・追跡外のファイルがある場合も残す。
3. worktree の中で `docker compose down --rmi local -v --remove-orphans` を実行する。**その worktree の DB ボリュームも消える**。本体の Compose ファイルを拾わないよう、作業場所直下の `compose.yaml` とプロジェクト名を指定する。
4. `git worktree remove`（`--force` なし）で消す。ブランチは残す。

Docker が動いていなければ「Docker の分が残った」と表示し、Git の片づけを続ける。Docker を起動したら `pnpm wt:prune --dry-run` で確認できる。

### 削除済み worktree の Docker 資源（`wt:prune`）

Git の登録や PR の有無にかかわらず、停止中を含む同じ Compose プロジェクトの全コンテナで `com.docker.compose.project.working_dir` を照合する。全てがこのリポジトリの `.claude/worktrees/` 直下の同じ場所を指し、既定のプロジェクト名が一致し、場所がもう無く、ロックも無い場合だけ消す。コンテナと、同じ `com.docker.compose.project` ラベルのボリューム・ローカルイメージが対象。共有の PostgreSQL イメージは残す。

作業場所が不明なもの、同名で作業場所が複数あるもの、コンテナが無くボリュームやイメージだけのものは「残す」と一覧に出す。名前だけでは別のクローンと区別できない。

### マージ済みの worktree とブランチ（`wt:prune`）

マージ済みの片づけ（`wt:prune`）は、次を**全部**満たすブランチだけを消す。1つでも外れたら理由を出して残す。

1. そのブランチを head にした PR が MERGED（squash merge なので `git branch --merged` では分からない）
2. ローカルの先頭がその PR の head と同じ、origin に残っていればその先頭も同じ
3. worktree がロックされておらず、中で動いているプロセスも、未コミットの変更・追跡外のファイルも無い（dry-run も同じ判定）

detached HEAD の worktree は、HEAD が `origin/main` に取り込み済みなら 3 を満たすときに消す。守るのは `main` と本体で開いているブランチ。GitHub に問い合わせられなければブランチは何も消さない。消したブランチは戻し方（`git branch <名前> <SHA>`）を出す。

### 自動で片づけるタイミング

Docker 資源とマージ済みの片づけは、必ず通る操作に相乗りさせる。新しいブランチを作る直前（`wt:new`）と、本体での pull の後（`.husky/post-merge`。裏で走らせて pull はすぐ返し、経過は `.git/wt-prune.log`）。rebase の pull（`pull.rebase=true`・エディタの「プル（リベース）」）では、本体に push していないコミットがあると git が post-merge を呼ばないので、`.husky/post-rewrite` が引数 `rebase` のときだけ post-merge へ渡す。定期実行にはしない（寝ている間は動かず、起きている間は作業の最中に消しに来る）。1回だけ飛ばすなら `SKIP_WT_PRUNE=1 git pull`。

**片づかないとき:** `.git/wt-prune.log` か `pnpm wt:prune --dry-run` の「残す」の理由を読む。PID が出ていれば、そのプロセス（開いたままのシェルなど）を閉じる。追跡外のファイルが出ていれば、要らないと確かめてから消すか、生成物なら `.gitignore` に足す。

## Codex

Codex 自身の worktree 機能は使わない（フックの用意と片づけから外れる）。`pnpm wt:new <名前>` を本体のクローンで流し、出たパスを作業ディレクトリにする（`.codex/config.toml` の読み替え）。hook は作業ツリーの `.codex/hooks.json` → `.claude/settings.json` から流れるので、worktree の中でも同じ判定が効く。

## やらないと決めたこと

| やらないこと | 理由 | 考え直す条件 |
| --- | --- | --- |
| `git worktree remove --force` | 未コミットの変更を黙って捨てる | — |
| 片づけを定期実行する | 上の「片づけ」 | — |
| 開いたままのシェルを自動で止める | 人が確かめている途中かもしれない。PID を出して人に閉じてもらう | — |
| D1 の雛形を作って複製する | 手元の D1 は作業場所ごとに分かれ、SQLite なのでマイグレーションを空から流しても速い | DB を作る段（#18）で、マイグレーションの適用が遅いと分かったとき |
| 重い工程（品質ゲート）をマシン全体で1本ずつ通すロック・lint のキャッシュの引き継ぎ | 並行がまだ少なく、ゲートは数秒で lint はキャッシュを使っていない | push の順番待ちでマシンが唸る・新しい worktree の初回のゲートだけ遅いと分かったとき（先に測る） |
