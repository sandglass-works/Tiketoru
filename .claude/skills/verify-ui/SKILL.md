---
name: verify-ui
description: デバッグして・画面で確認して・スクショを見せて・localhost の URL をください・PR 前に押してと頼まれたときに使う
---

**決定はこの台本が持たない。** 作業場所の分離と片づけは `docs/worktree.md`、確認結果は PR テンプレートの「押して確かめたこと」に従う。

1. 作業中の worktree で `pnpm mcp:setup --dry-run` を実行し、URL とプロファイルを確かめる。接続中の `playwright` がプロジェクトの起動コマンドかを見る。本体で起動した接続が残っていたら worktree から接続し直す。プロファイルを共有しない。
2. `pnpm dev` を起動する。既に起動中なら割当ポートで待つ PID の cwd を確かめる。他の作業場所のサーバーなら触らずに止まる。
3. 表示された localhost の URL を開く。必要な要素を探して押し、変化を確かめる。見切れは `browser_evaluate` で寸法を読む。撮影前に毎回サイズを合わせ、`innerWidth` と `innerHeight` を確かめる。標準は 1280×800。
4. 撮影画像は `screenshots/<日付>/<issue番号>/` を作って PNG として保存する。名前を明示し、返されたパスを伝える。画像や全ページのスナップショットを会話へ取り込まない。
5. 遷移が失敗したときも `browser_close`。自分が立てたサーバーは `pnpm dev:stop` で止める。既に動いていたサーバーは持ち主に任せる。閉じ損ねたら `pnpm mcp:reap --dry-run` で対象を確かめる。
