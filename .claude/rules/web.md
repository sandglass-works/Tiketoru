---
paths:
  - "src/web/**"
  - "index.html"
---

# 画面

- 参考にするデザインシステムを名指しして寄せ、独自のデザインを考えない。購入と決済の流れは Stripe Checkout、部品・余白・文字は GitHub Primer。
- 送信は結果を返し、失敗時は入力を保つ。共通文言は `src/web/copy/`、必要な注記には理由を渡す。見出しは意味別のアイコンを使う。色・角丸・影は CSS トークンを使う。
- 画面は `domain`・`lib` と、`worker` の型（`import type`）だけを読む（`tests/layers.test.ts` が落とす）。
