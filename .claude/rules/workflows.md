---
paths:
  - ".github/**"
---

# GitHub Actions・PR テンプレート

- 必須チェックは `quality-gate` の1本。工程を足すときはジョブを増やさず、`pnpm gate` の中に足す。
- `on:` に `push:` を足さず、`merge_group:` を外さない（main へは merge queue を通してだけ入る）。決まりは `tests/workflows.test.ts`、GitHub 側の設定は `docs/github-settings.md`。
- 式（`${{ … }}`）を `run:` に直に埋め込まず、`env:` で渡す（PR の題・本文・ブランチ名のメタ文字がコマンドになる）。
- ランタイムと pnpm の版を書かない。下ごしらえは `.github/actions/setup` が `packageManager`・`devEngines.runtime` から入れる。`actions/setup-node` を使わない。
- actions は commit SHA で固定し、行末のコメントに版を書く。全ジョブに `timeout-minutes`、`permissions` は要る分だけ。
