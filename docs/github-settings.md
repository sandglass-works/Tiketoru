# GitHub の設定

GitHub の画面か API でしか持てない設定の記録。**この表が正**で、変えたら同じ PR でこの表も直す。
各行の `` `キー: 値` `` は `pnpm github:check`（`scripts/github-settings/check.ts`）が API で読んだ値と照合する。

## 照合の手順

1. `gh auth status` で、このリポジトリを読めるアカウントでログインしていることを確かめる
2. `pnpm github:check` を回す。一致すれば `✓ … 一致（N項目）`、食い違えば行番号と「文書／GitHub」の値が並ぶ
3. 食い違ったら、どちらが正しいかを決める。画面で変えたのが正しければこの表を直し、表が正しければ GitHub 側を戻す

照合するもの:

- 表に書いたキーは全部比べる。API に無いキーは落とす（打ち間違いで黙って緑にしない）
- 表に無い ruleset や、表に無いルールの種類が GitHub 側にあっても落とす（画面で足したものの記録漏れ）
- キーの先頭は API の出どころ。`repo.` は `repos/{owner}/{repo}`、`security.` は脆弱性の警告・非公開の報告・CodeQL の各 API、`actions.` は `actions/permissions` と `actions/permissions/workflow`、`rulesets.<名前>.` は ruleset（ルールは `rules.<種類>` で引く）

設定を変えるときの決まり:

- エージェントが変えるときは、変える項目と前後の値を表で見せて了承を取ってから、1項目ずつ書き込む。書いたら毎回読み直す（受け付けなかった項目を黙って捨てる API がある）
- 変えた PR で、この表を直して `pnpm github:check` を緑にする

## ブランチの流れ

作業ブランチ（`<種類>/<issue 番号>-<英小文字の短い名前>`）から `main` へ直接 PR を出す（GitHub Flow）。中間ブランチ（`release/*` など）は挟まない。
ブランチ名の形は CI の `quality-gate` の最初の段が見る。CI の範囲と決まりは `.github/workflows/ci.yml` の冒頭と `tests/workflows.test.ts`。

## `main` の保護

ruleset `main` で持つ（旧来のブランチ保護は置かない。merge queue を API で設定できるのは ruleset だけのため）。

| 項目 | 値 | 理由 |
| --- | --- | --- |
| 対象 | `rulesets.main.target: "branch"`・`rulesets.main.ref_name: {"exclude":[],"include":["refs/heads/main"]}` | |
| 効かせ方 | `rulesets.main.enforcement: "active"` | |
| 例外にする人 | `rulesets.main.bypass_actors: []` | 管理者も例外にしない。自分だけの抜け道を作らない |
| 削除 | `rulesets.main.rules.deletion: {}` | 禁止 |
| force push | `rulesets.main.rules.non_fast_forward: {}` | 禁止 |
| PR を経ないと入れない | `rulesets.main.rules.pull_request.allowed_merge_methods: ["squash"]` | 1つの issue を `main` の1コミットにする |
| 承認の人数 | `rulesets.main.rules.pull_request.required_approving_review_count: 0` | 人のレビューの代わりを CI と走査テストに持たせる。マージは人が押す |
| 必須チェック | `rulesets.main.rules.required_status_checks.required_status_checks: [{"context":"quality-gate","integration_id":15368}]` | まとめ役の1本だけ（出し手は GitHub Actions の app に限る。手元から状態を書いても数えない）。ジョブ名を並べると、足したときに張り替え忘れて素通りになる |
| 最新の `main` への追従（strict） | `rulesets.main.rules.required_status_checks.strict_required_status_checks_policy: false` | merge queue が最新の `main` と合わせた木で確かめるので、PR を手で追従させない |
| merge queue のマージ方式 | `rulesets.main.rules.merge_queue.merge_method: "SQUASH"` | PR のマージ方式と同じ |
| まとめ方 | `rulesets.main.rules.merge_queue.grouping_strategy: "ALLGREEN"` | 並んだ PR の全部が緑のときだけ入れる |
| 同時に組む木の数 | `rulesets.main.rules.merge_queue.max_entries_to_build: 5` | 1人で回す本数に合わせる |
| 1回に入れる数 | `rulesets.main.rules.merge_queue.min_entries_to_merge: 1`・`rulesets.main.rules.merge_queue.max_entries_to_merge: 5` | |
| 入れる前に待つ時間 | `rulesets.main.rules.merge_queue.min_entries_to_merge_wait_minutes: 0` | 並ぶのを待たずに入れる |
| チェックを待つ時間 | `rulesets.main.rules.merge_queue.check_response_timeout_minutes: 30` | `quality-gate` の打ち切り（20分）より長くする |

merge queue に移った理由: strict のままだと、PR が並んだとき1本マージするたびに残りを最新の `main` へ追従させて CI を回し直すことになる。
GitHub 側で作る追従のマージコミットで、エージェントの手元のブランチも遅れる。キューなら人は「Merge when ready」を1回押すだけで、確かめた木がそのまま `main` になる。

## リポジトリの設定

| 項目 | 値 | 理由 |
| --- | --- | --- |
| 公開 | `repo.visibility: "public"`・`repo.default_branch: "main"` | |
| マージ方式 | `repo.allow_squash_merge: true`・`repo.allow_merge_commit: false`・`repo.allow_rebase_merge: false` | squash だけ。ruleset と同じ |
| squash のコミットの題と本文 | `repo.squash_merge_commit_title: "PR_TITLE"`・`repo.squash_merge_commit_message: "PR_BODY"` | PR 本文の「確かめたこと」を履歴に残す |
| マージ後のブランチの削除 | `repo.delete_branch_on_merge: true` | |
| PR のブランチを最新にするボタン | `repo.allow_update_branch: false` | merge queue が最新の `main` と合わせるので、手で追従させない |
| 自動マージ | `repo.allow_auto_merge: false` | merge queue が代わりを持つ |

## セキュリティ

| 項目 | 値 | 理由 |
| --- | --- | --- |
| Dependabot alerts | `security.vulnerability_alerts: true` | 公表された脆弱性に気づく口 |
| Dependabot security updates | `repo.security_and_analysis.dependabot_security_updates.status: "enabled"` | GitHub Flow なので、`main` 向けに作られる PR が運用と合う。CI はブランチ名 `dependabot/*` を通し、本文の検査は飛ばす（上流の公開済みの変更履歴のため） |
| Secret scanning | `repo.security_and_analysis.secret_scanning.status: "enabled"` | public の既定 |
| push protection | `repo.security_and_analysis.secret_scanning_push_protection.status: "enabled"` | public の既定。手元のフック（`docs/public-repo.md`）とは別の層 |
| 脆弱性の非公開の報告 | `security.private_vulnerability_reporting.enabled: true` | 発見者が修正前の詳細をメンテナーに直接報告できるようにする |
| Code scanning（CodeQL） | `security.code_scanning_default_setup: "configured"` | GitHub の既定構成で TypeScript と GitHub Actions を継続的に解析し、脆弱性を見つける |

Dependabot version updates は [`.github/dependabot.yml`](../.github/dependabot.yml) で設定する。pnpm の依存と、CI のワークフロー・composite action が使う外部 action を週1回確認し、更新を既存の CI で検証する。レビュー量を抑えるため、通常更新の未処理 PR は pnpm と GitHub Actions で各2本までとする。

## Actions の権限

| 項目 | 値 | 理由 |
| --- | --- | --- |
| Actions | `actions.permissions.enabled: true` | |
| 使える action | `actions.permissions.allowed_actions: "all"` | CI で使う外部 action を許可する |
| action の完全長 SHA 固定 | `actions.permissions.sha_pinning_required: true` | タグの付け替えで実行するコードが変わるのを防ぐ。固定漏れは `tests/workflows.test.ts` で検出し、GitHub 側でも実行を止める |
| ワークフローのトークンの既定 | `actions.workflow.default_workflow_permissions: "read"` | 書き込みが要るジョブだけ `permissions` で足す |
| ワークフローが PR を承認する | `actions.workflow.can_approve_pull_request_reviews: false` | |

## 入れていないもの

| 入れていないもの | 理由 |
| --- | --- |
| 人の承認ラベルで本番反映を止めるチェック | CI から本番へ出さない。マージは人が押す |
| リポジトリで管理する定期ワークフロー | 足すときは、失敗したら issue を立てる段までを1セットにする |
| ボード（Project） | issue の一覧で足りる |
| CODEOWNERS | レビューを必須にしていない |
