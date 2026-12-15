---
name: pr
description: PR を出すときの台本。実装を終えて「PR を出して」と頼まれたら、または自分で PR を作る前に必ず使う。push → PR → CI → issue へのコメントまで。マージは人
argument-hint: <issue 番号（省略時はブランチ名から取る）>
---

**決定はこの台本が持たない。** 決定は `CLAUDE.md` の「ブランチと PR」にあり、ここはコマンドの叩き方と止まる場所だけ。着手は skill `start`。

## 1. 番号を決める

`$ARGUMENTS`、空ならブランチ名（`<種類>/<番号>-…`）から取る。取れなければ聞く。

## 2. 差分を確かめる

```bash
git fetch origin
git diff --stat origin/main...HEAD
```

関係の無い差分（別の issue の変更・スクショ・一時生成物）が混ざっていたら止まる。

## 3. 新しく足した処理を点検する

字面の写しは品質ゲート（jscpd）が落とすが、名前を変えた同じ処理・標準機能の自作は機械に拾えない。差分で足した関数・コンポーネント・フックを書き出し、既存・台帳・標準機能・依存と比べる。手順と観点、サブエージェントに出す条件は [review.md](review.md)。

## 4. push する

```bash
git push -u origin HEAD
```

push の前に git のフックが公開の見張りと品質ゲート（`pnpm gate`）を回す。ゲートが落ちたら、出たログを読んで直してから push し直す。
公開の見張りが止めたら、出た箇所を言い換える（`--no-verify` は使わない）。
最新の `main` と食い違っていれば、先に `git rebase origin/main` する。

## 5. PR を作る

本文は `.github/pull_request_template.md` の節をそのまま使い、`scratch/` の一時ファイルに書いて渡す。

```bash
gh pr create --base main --title "<日本語の要約>" --body-file <一時ファイル>
```

- 「概要」: 変更の概要を2〜3行。ついでに直したものがあれば1行
- 「設計メモ」: issue に書いた設計メモのコメントの URL。書いていなければ「なし（<理由>）」
- 「新しく足した処理」: 手順3の点検の結果を1行
- 「確かめたこと」: 回したコマンドと結果。確かめていないことも書く
- 末尾の `Closes #<番号>`

## 6. CI を待つ

```bash
gh pr checks <PR 番号> --watch
```

`quality-gate` が落ちたら、ログ（`gh run view <run id> --log-failed`）を読んで直し、push し直す。

## 7. issue にコメントする

```bash
gh issue comment <番号> --body-file <一時ファイル>
```

書くのは変更の概要・PR のリンク・ついでに直したもの。チャットの中で完結させない。

## 8. ここで止まる

マージはしない（フックと settings の deny で塞いである）。
最後に「**ここで止まります。<PR の URL> のレビューとマージ（Merge when ready で merge queue へ）をお願いします。**」と書いて終える。
