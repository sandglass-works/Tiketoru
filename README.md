# Tiketoru

販売開始の瞬間にアクセスが集中する公演のチケットを、二重販売なく売るための販売システム。

設計と進め方は [docs/README.md](docs/README.md) から。

## 手元で動かす

Node.js 24 と pnpm（`package.json` の `packageManager` の版）を使う。

```sh
pnpm install   # git のフック（公開の見張り）も入る
pnpm dev       # 画面と API を手元の Workers の実行環境で動かす（cf dev）
pnpm gate      # 型検査・lint・テスト・本番 mode のビルド（CI の quality-gate と同じ中身）
```
