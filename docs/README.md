# docs の索引

決定は `CLAUDE.md`（毎ターン効かせるもの）に置き、ここには理由・手順・基準を置く。

| 文書 | いつ読むか |
| --- | --- |
| [design/README.md](design/README.md) | 構成・データモデル・状態遷移・待合室・API・負荷試験の設計を知りたいとき。実装の前に、触る部分の資料を読む |
| [public-repo.md](public-repo.md) | issue・PR・コミットに何を書いてよいか迷ったとき。見張りが止めたとき。漏れたとき |
| [github-settings.md](github-settings.md) | ruleset・マージ方式・merge queue・セキュリティなど GitHub 側の設定を変えるとき・確かめるとき（`pnpm github:check`）。CI の範囲の理由は `.github/workflows/ci.yml` の冒頭 |
| [deploy.md](deploy.md) | デプロイ前のビルドと dry-run、環境別の資源・secret、DB と Worker の更新順を確認する |
| [ops.md](ops.md) | 販売を止めて復旧するとき。DLQ 再投入、手動照合、在庫の確認・復元、DB の時点復元後の確認と販売再開の手順を読む |
| [load-testing.md](load-testing.md) | 手元で k6 の取り合いを実行し、発券数と試験後の整合性を確かめる |
| [testing.md](testing.md) | テストをどの層（拡張子）に書くか、規約を eslint と走査テストのどちらで持つか迷ったとき。品質ゲートが落ちたとき・工程を足すとき |
| [worktree.md](worktree.md) | タスクごとの worktree の作り方・片づけ方と、片づかないとき・ブラウザの画面確認・ポートや秘密のファイルの扱いを知りたいとき（`pnpm wt:*`） |
| [agents.md](agents.md) | エージェントのフック・権限・skill・Codex への写しを足す・直すとき。フックに止められて理由を知りたいとき |
