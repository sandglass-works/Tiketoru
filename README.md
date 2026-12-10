# Tiketoru

販売開始の瞬間にアクセスが集中する公演のチケットを、二重販売なく売るための販売システム。

設計と進め方は [docs/README.md](docs/README.md) から。

## 手元で動かす

Node.js 24 と pnpm（`package.json` の `packageManager` の版）を使う。

```sh
pnpm install   # git のフック（公開の見張り）も入る
pnpm gate      # 型検査とテスト
```
