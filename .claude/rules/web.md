---
paths:
  - "src/web/**"
  - "index.html"
---

# 画面

- 参考にするデザインシステムを名指しして寄せ、独自のデザインを考えない。購入と決済の流れは Stripe Checkout、部品・余白・文字は GitHub Primer。
- 補足の説明文や副ラベルを足さず、配置と見た目で伝える。
- 画面は `domain`・`lib` と、`worker` の型（`import type`）だけを読む（`tests/layers.test.ts` が落とす）。
