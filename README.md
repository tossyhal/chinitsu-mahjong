# Chinitsu Mahjong

索子36枚で遊ぶ、二人用のオンライン清一色麻雀です。聴牌も和了も自分で判断し、誤った宣言には原則としてその場で役満払いを適用します。

友人対戦のMVPを開発中です。ルールと受け入れ条件は[仕様書](docs/specification.md)、契約の検査・レビュー方法は[開発手順](AGENTS.md)を参照してください。

## ローカル開発

Linux（glibc）またはmacOSのx86_64・ARM64で、mise、Git、Bash、curl、tar、SHA-256検査コマンド、Rust 1.93.1と `wasm32-unknown-unknown` ターゲットを用意します。

```sh
mise install --locked
pnpm install --frozen-lockfile
./scripts/ael bootstrap
mise run db-local
mise run dev
```

`mise run db-local` は `cf d1 migrations apply --local` でローカルのD1に戦績・ゲスト・席予約・受付制限のテーブルを作ります。適用済みの移行は再実行せず、外部のD1には接続しません。`cloudflare.config.ts` のDB識別子はローカル専用です。

`http://127.0.0.1:8787/` に仮の起動画面が表示されます。ゲスト登録と再開のAPIは `POST /api/session` です。ブラウザ画面との接続は開発中です。終了するには `Ctrl-C` を押します。ポートが使用中なら起動は失敗します。

Workerの疎通は別のターミナルから確認できます。

```sh
curl -i http://127.0.0.1:8787/api/health
```

`200` と `{"status":"ok"}` が返ります。これはWorkerの応答確認であり、ゲームや外部サービスの稼働確認ではありません。

```sh
mise run check  # 型・lint・formatと下記のテスト
mise run test   # Vitestと卓・戦績のNode.jsテスト
mise run build  # cf build。成果物は .cloudflare/output/v1/
mise run spec   # AELと受け入れ条件のID・名称を照合
```

`mise run test-table` はローカルの開発サーバーを停止してから実行します。別の一時ディレクトリで `cf dev` を起動し、2クライアントでゲスト登録、招待、参加、両者の準備、WebSocketの引き継ぎ、最初の局の精算と双方切断を検査します。テスト終了後は一時DBとサーバーを破棄します。実サービスには接続しません。

`mise run test-wasm` では実Wasmを使い、卓の入力受付・時計・精算・席別表示を通して仕様書のT01〜T04の基本経路を検証します。この試験の保存先はメモリです。実際の通信や永続化、流局申告、槓、対戦全体の進行は対象外です。

`node --test worker/table/hand-storage.test.ts` は現局をSQLiteに保存し、Alarmと通知を模擬して復旧を検査します。未提示と受付開始で各1行、20回の判断開始で計40行とAlarm予約1回です。§11の計画値（平均1.6行／操作）を超えるため、この結果だけでは無料枠での運用を見込めません。

Vitestの対象は仮画面と `worker/` 直下の疎通テストです。卓と戦績の処理にはNode.js標準のテストランナーを使用します。戦績の試験は `worker/accounts/results.sql` を一時的なSQLiteに適用し、勝敗・引き分けと連勝の一括反映、応答消失後の再送を検証します。実際のD1への接続や設定変更は行いません。`mise run spec` はAELの契約変更が未承認の場合、終了コード3になります。試験実行や契約承認の代わりにはなりません。

PRのCIでは上記の検査に加え、Rust 1.93.1のfmt・clippy・テスト・Wasmビルドと、ネイティブ版とWasm版の局再生の照合を実行します。ローカルで照合と転送込みの計測を行うには `mise run test-wasm` を実行します。[ルールエンジン](engine/README.md)と[サーバー専用Wasm](engine-wasm/README.md)に検査範囲を記載しています。

ローカル開発とビルドはCloudflare公式 `cf` CLIとViteプラグインを使い、ログインやデプロイを必要としません。タスクはCLIのテレメトリーを無効にし、Miniflareの `Request.cf` 情報の取得を抑止して既定の代替データを使います。デプロイ元は将来も `main` のみとし、実デプロイやCloudflareの設定変更は別途承認を得ます。
