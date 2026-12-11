---
name: start
description: issue に着手するときの台本。「#<番号> に着手して」「#<番号> を対応して」「この issue をやって」と頼まれたら最初に使う。重複の検索から、作業ブランチを切るところまで
argument-hint: <issue 番号>
---

**決定はこの台本が持たない。** 決定は `CLAUDE.md` の「進め方」「ブランチと PR」にあり、ここはコマンドの叩き方と止まる場所だけ。
PR を出すところからは skill `pr`。

**番号**: `$ARGUMENTS`。空なら依頼の文面から取り、それでも無ければ聞く（推測で進めない）。以下 `<番号>` はこれを指す。

## 1. 手元が汚れていないか

`git status --short` が空でなければ止まって聞く。別の作業の変更を新しいブランチへ持ち込まない（`git stash` はフックが止める）。

## 2. issue を読む

```bash
gh issue view <番号> --json title,body,state,labels,comments
```

閉じている issue なら、着手してよいか聞いて止まる。

## 3. 同じ症状の issue と PR を探す

issue の症状を表す語を2〜3個選び、それぞれで引く。

```bash
gh issue list --search "<語>" --state all --limit 20
gh pr list --search "<語>" --state all --limit 20
```

同じことを直している issue や PR が見つかったら、番号を添えて止まる（二重に直さないため）。

## 4. 作業ブランチを切る

```bash
git switch main && git pull --ff-only
git switch -c <種類>/<番号>-<英小文字の短い名前>
```

種類は `feat`・`fix`・`chore`・`docs`・`refactor`・`test` から、コミットの中身と矛盾しないものを選ぶ。同じ番号のブランチが手元か origin に既にあれば、引き継ぎか取り違えかを聞いて止まる。

## 5. 書き始める前に

- 仕様を入れる issue なら、仕様の手順0の調査の結果を見せて了承を取ってから書き換える。
- 不具合の修正なら、**直す前に**症状を再現するテストを書いて落ちることを確かめる（直した1行の写しにしかならないなら書かず、理由を PR 本文に書く）。
- 触るディレクトリの規約は `.claude/rules/` がファイルを開いた時点で載るので、先回りして読まない。理由や手順が要れば `docs/README.md` の索引から1文書だけ開く。
