---
paths:
  - ".claude/hooks/**"
  - ".claude/settings.json"
  - ".claude/skills/**"
  - ".claude/rules/**"
  - ".codex/**"
  - "tests/agent/**"
  - "CLAUDE.md"
---

# エージェントの設定（フック・権限・skill・Codex への写し）

- フックは TypeScript で書き、`.claude/hooks/run.sh` から Node で動かす。止める判定は `checks/` に1ファイルずつ置き、`checks/index.ts` に登録する。
- Bash の判定は `lib/shell.ts` の `commandsOf()` を通す。動詞は argv の先頭だけを見て、引数は1つずつ比べる。コマンド文字列や、argv をつないだ文字列に正規表現を当てない。
- 止めるときは `deny` だけを返す（`allow` を返さない）。判定できなければ何も出さずに素通りする。終了コードは常に 0。拒否文には代わりの口を書く。
- 判定を足したら `tests/agent/hooks.test.ts` に MUST_DENY と MUST_ALLOW を足す。引用符の中・ヒアドキュメントの本文・検索語やパスに止める語が出るだけのものを MUST_ALLOW に入れる。
- `settings.json` の Bash の deny / ask を足したら、`.codex/rules/claude-permissions.rules` にも写す（漏れは `tests/agent/codex.test.ts` が落とす）。
- `.codex/hooks.json` は変えない（変えると Codex で人の信頼のやり直しになる）。フックを足すのは `settings.json` だけ。
- skill の `name` はディレクトリ名と同じ。`description` は「いつ使うか」を依頼の言い回しで書く。引数は `$ARGUMENTS`。
- skill と `CLAUDE.md` に Claude Code だけの道具名を書いたら、`.codex/config.toml` の読み替えにも足す。
- 字数の上限は `tests/agent/budget.test.ts`。当たったら skill `claude-config` の「上限に当たったとき」で削る。
