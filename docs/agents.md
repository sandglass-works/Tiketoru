# エージェントへの指示・権限・フック

Claude Code と Codex に、同じ指示・skill・権限・フックを効かせる仕組みの置き場と理由。決定は `CLAUDE.md`、手順は `.claude/skills/` が持つ。

## 置き場

| もの | 置き場 | Codex への渡し方 |
| --- | --- | --- |
| 毎ターン効かせる決定 | `CLAUDE.md` | `AGENTS.md` が `CLAUDE.md` へのシンボリックリンク |
| 手順（着手・PR・置き場の決め方・委任） | `.claude/skills/` | `.agents/skills` が `.claude/skills` へのシンボリックリンク |
| 触る場所ごとの規約 | `.claude/rules/` | フックが、触ったパスに当たる規約を載せる |
| 許可・確認・拒否 | `.claude/settings.json` の `permissions` | Bash の deny / ask を `.codex/rules/claude-permissions.rules` へ写す |
| 押せないようにする判定 | `.claude/hooks/`（`settings.json` に登録） | `.codex/hooks.json` が `.codex/hooks/claude-hooks.sh` を呼び、`settings.json` の hooks を流す |
| Claude Code だけの道具の読み替え | — | `.codex/config.toml` の `developer_instructions` |

書き写さないのは、置き場が2つになると片方が古くなり、Codex 側では拒否が「お願い」に格下げされるため。突き合わせは `tests/agent/codex.test.ts`。

## フックが止めるもの

| 判定 | 止めるもの | なぜ |
| --- | --- | --- |
| `secret-files` | `.env*`・`.dev.vars*` の読み書き（Read 系の道具と Bash の両方）、`gh auth token` | settings の deny は名前を列挙した分しか塞がず、Bash の deny は先頭一致なので `grep KEY .env` を捕まえられない。トークンが取れればフックの外からマージできる |
| `public-text` | gh で GitHub へ書く本文の、公開してはいけない文字列 | `docs/public-repo.md` |
| `hook-bypass` | `--no-verify`・`HUSKY=0`・`core.hooksPath` の付け替え | git のフック（公開の見張り）を飛ばさない |
| `merge` | `gh pr merge`、`gh api` の REST・GraphQL のマージ（ファイル・標準入力で渡したものも）、`main` への push（引数なしで `main` の上から押すもの・`--all` を含む） | 入れてよいかの判断はエージェントから見えない |
| `shared-git` | `git stash`、`git config` の書き込み、本体のクローンでのブランチの切り替え（`git switch`・`git checkout <ブランチ>`・`gh pr checkout`。`main` へ戻る・ファイルを戻すのは通す） | `.git` は全部の作業場所で共有していて、他人の退避や設定に当たる。本体は全部のセッションの足場で、切り替えると別のセッションのファイルが入れ替わる（作業は worktree で。[worktree.md](worktree.md)） |
| `local-cleanup` | 名前一致の `pkill`・`killall` | 別のセッションや人の dev サーバーまで落とす |
| `design-memo` | 依存の追加・新しいテーブル（`.sql` の `CREATE TABLE`・`src/` の `pgTable(`）・`src/` 直下の新しいディレクトリを含む `gh pr create` で、本文に issue コメント（`#issuecomment-`）へのリンクが無いもの | 後から戻すのが高くつく判断は、設計メモの承認を取ってから作る（skill `start` の手順5・[design/choices.md](design/choices.md)）。比べる先や git が読めなければ素通り |

フックが壊れたとき（Node が無い・入力が壊れている）は素通りする。日常の作業が全部止まる方が害が大きく、最後の砦は settings の deny と git のフック。

止めずに知らせるもの（`additionalContext` だけを返し、許可は返さない）:

| 判定 | 知らせるとき | なぜ |
| --- | --- | --- |
| 規約の注入（`lib/rules.ts`） | 触ったパスが `.claude/rules/` の `paths:` に当たる | Read 以外（Write・Bash）では規約が載らない |
| `memory-placement` | エージェントのメモリへ書く（Write 系と、Bash のリダイレクト・`tee`・`sed -i`・`cp`・`mv`・`touch`） | メモリ機能の組み込みの指示（覚えたことはメモリへ）が skill より先に効き、全員に効く決まりや、その対応限りの経緯がメモリに溜まる。このマシンだけのことはメモリが正しいので止めない |
| `verify-before-pr` | 画面の差分がある `gh pr create` の本文に、押した操作が無い | エージェントは `--body` でテンプレートを飛ばす |

止めないと決めたもの:

- 最後の報告の言語を検査する Stop フック。まだ破られていないため

## 権限の線

- **deny**: エージェントにさせない・取り消せない（秘密のファイル・マージ・削除・トークンの取り出し・git のフックの飛ばし）
- **ask**: 人がその場で判断する（デプロイ・秘密の登録・リポジトリの設定）
- **allow**: 毎日やる・取り消しが効く（ゲートの各工程・issue と PR の作成・編集・コメント・close・sub-issue の親付け）

自動許可の判定に毎日の操作を任せない。判定が揺れ、同じ操作が止まったり通ったりする。

## Codex で人がやること

- Codex で、このリポジトリの hook の宣言を信頼する（`/hooks`）。`.codex/hooks.json` を変えたらやり直しになるので、hook を足すのは `settings.json` だけにする
- 効いていることの確かめ方: `codex debug prompt-input "hi"` に指示と skill が出る／`codex execpolicy check --rules .codex/rules/claude-permissions.rules gh pr merge 1` が `forbidden` を返す
