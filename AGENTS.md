# Chinitsu Mahjong の仕様と開発手順

ゲームの仕様は [docs/specification.md](docs/specification.md) を正本とする。開発は§12の順序で進め、`develop` から作業ブランチを切り、PRで検査・レビューして取り込む。Cloudflareは公式の `cf` CLIを使い、Wrangler CLIは使わない。デプロイ元は `main` に限定する。実デプロイ（プレビューを含む）や課金は別途承認が必要。

## 初回の準備

リポジトリ直下で実行する。Linux（glibc、WSL含む）またはmacOSのx86_64・ARM64、Git、Bash、curl、tar、SHA-256検査コマンド、mise、Node.js 24を使用する。AELの検査だけを準備する場合はゲーム用の依存関係は不要。アプリ全体の起動やテストを行うセットアップは [README.md](README.md) を参照する。

```sh
./scripts/ael bootstrap
mise run spec
```

`bootstrap` は [AEL v0.3.0](https://github.com/0xff-ai/ael/releases/tag/v0.3.0) の公式配布物を取得し、固定したSHA-256とバージョンを検査してこのリポジトリのGit管理領域に置く。グローバル設定は変更しない。以後の検査にはダウンロードも常駐プロセスも不要。

ステージした内容も検査するには、ローカルで次を実行する。既存のフックがあれば先に `--dry-run` で変更先を確認する。リポジトリの移動後は絶対パスを更新するため再実行する。

```sh
./scripts/ael hook install git-pre-commit --bin "$PWD/scripts/ael"
./scripts/ael hook status
```

## 変更ごとの手順

1. 開発手法のpstack（リポジトリ付属のCLIや追加パッケージではない）に従い、完了条件と検証方法を決める。`./scripts/ael map` で境界を確認し、編集前に `./scripts/ael contract <対象パス>` で所有者・禁止依存・関連テストを読む。
2. 仕様変更は§10の試験IDから追う。例：`./scripts/ael inspect requirement.t23` で双方切断の担当処理、`./scripts/ael inspect state.table::presence` で復帰時の遷移を確認する。
3. 実装を追加するときは、同じ変更で `.ael/` に担当ファイル（`owns`）、主要な実装（`code`）、実在する試験（`verified_by`）を結ぶ。試験がない保証は `unverified` に理由を残す。`./scripts/ael vet` で未検証箇所と実際の依存を確認する。
4. `mise run spec` を実行する。AELのエラー・警告、§10と要件のID・名称の不一致は失敗。条件本文の意味は自動比較しない。対応する動作試験を別途実行し、差分と実際の挙動を確認する。

`.ael/requirements.k` は要件、`system.k` は依存境界と情報の所有者、`behavior.k` は操作・順序・接続状態、`policy.k` は制約・保証・設計判断を定義する。`ael.pins` は登録した検証ファイルや署名などのハッシュであり、試験実行の記録ではない。`mise run spec` では受け入れ条件の照合に加えて実装コードの依存境界・シンボル・アンカーも検査するが、AEL自体は試験の実行や意味の同一性を証明しない。

## 契約のレビュー

- `spec/readonly`（終了コード3）は承認待ち。`git diff HEAD -- .ael/` と `./scripts/ael diff` で影響を示す。既存の仕様に沿う実装・試験の紐付けは統括レビュー担当が承認できる。ゲーム仕様や重要な設計の変更は依頼者が承認する。
- 試験・署名の追加や変更は元の保証が失われていないかを確認し、試験を実行する。レビュー担当者が内容を確認してから `./scripts/ael pin` で固定情報を更新し、差分もレビューする。自動更新や検査を通すだけの除外は禁止。
- 承認した変更に限り、レビュー担当者が `./scripts/ael check --allow-spec-edit --strict` で検査し、`git -c ael.allowSpecEdit=true commit` でそのコミットだけを許可する。確定した版で `mise run spec` を再実行する。PRではマージ先の先端と `ael diff --fail-on-breaking` で比較する。CIの成功は契約変更への承認ではない。
