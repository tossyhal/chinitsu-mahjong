# サーバー専用 Wasm 局再生

`engine/` をそのまま使い、サーバーが保持する初期配牌と受理済み操作列から同じ局を再生します。ブラウザや公開 API に配布しないでください。このクレートは手牌、山順、実牌 ID、捨て牌、非公開の裁定を扱います。入力・戻り値・Wasm メモリをクライアントやログへ出さず、卓側で許可リストから席別データを作ってください。実牌 ID は牌種を推測できる内部 ID であり、公開用 ID に使えません。

## 呼び出し

`src/bridge.ts` は Node 固有の API を使いません。事前にロードした `WebAssembly.Module` を渡し、戻り値をサーバー内だけで使います。Node 24 でのみ実行検証済みです。Workers/DO への組み込み・デプロイは未検証です。

```js
import { createRoundEngine } from "./engine-wasm/src/bridge.ts";

const engine = createRoundEngine(wasmModule);
const result = engine.run({
  order: shuffledTileIds, // サーバーでシャッフルした 0〜35 の置換
  dealer: 0, // 0 または 1
  points: [100000, 100000],
  deposits: 0, // 繰越供託の本数
  honba: 0,
  actions: acceptedActions,
});
```

`order` の先頭13枚が席0、次の13枚が席1、最後の10枚が山です。親の最初の摸牌はエンジンが行います。`actions` は最大64件で、各操作は次のいずれかです。

```js
{ seat: 0, kind: 'discard', tile: 12 }
{ seat: 0, kind: 'riichi', tile: 12 }
{ seat: 0, kind: 'tsumo' }
{ seat: 1, kind: 'ron' }
{ seat: 1, kind: 'pass' }
{ seat: 1, kind: 'chi', tiles: [8, 12] }
{ seat: 1, kind: 'pon', tiles: [16, 17] }
```

ID はあくまで例です。`order` と操作は信頼されたサーバー内部のデータであり、クライアントから山や座席を受け入れてはいけません。点数と繰越供託の合計は20万点です。エンジンは乱数を生成しません。卓は暗号学的乱数による偏りのないシャッフル、席・接続世代・受付・期限・再送・所有・形式の検査を行ってから操作を追加する必要があります。

戻り値の `status` は `ongoing`、`win_settled`、`chombo`、`draw_pending`、`error` です。`win_settled` は精算済みで、`phase.outcome.scoring` に通常役と翻数または役満と倍率、支払点、回収した供託の点数、和了形と和了牌の割当が入ります。`draw_pending` は流局申告・精算が未実装の状態です。`chombo` は受理された誤宣言による局結果です。`error` は不正な入力や再生できない操作で、局結果ではありません。操作エラーには0始まりの `action_index` が付きます。エラーや未精算を確定結果として送ってはいけません。正常時の `phase`、`players`、`points`、`deposits`、`wall_remaining` もすべて秘密の内部状態です。

呼び出しごとに最初から再生するため、継続には初期配牌と確定操作列の安全な保存が必要です。戻り値だけから未公開のフリテン等を復元することはできません。卓は保存と通知の順序、局終了後の山の削除、実行中の局に対するルール版・形式版の固定を管理してください。再生方式の費用は操作列とともに増えます。Wasm インスタンスは同期的に実行し、呼び出し中の入力・出力だけをホストのコールバックで受け渡します。トラップ等で呼び出しが失敗したインスタンスは再利用できず、作り直す必要があります。

## 検証

リポジトリ直下から実行します。Rust と `wasm32-unknown-unknown` ターゲット、mise が固定する Node 24 が必要です。Cargo の追加ライブラリや wasm-bindgen は不要です。

```sh
mise run test-wasm
```

Node の検査は同じバイナリ入力を別プロセスのネイティブ版と実 Wasm に渡し、T01〜T04の代表局面と各途中状態、誤入力、流局、副露を比較します。`native-replay` と固定局面はテスト専用であり Wasm には含めません。操作の認証・再送・期限、画面や通信の非開示、全役と精算、Workers の動作はこの検査の対象外です。ルールエンジン自体の範囲は [`engine/README.md`](../engine/README.md) を参照してください。

レイテンシは同じ Node 検査で表示します。各局面で200回ウォームアップ後、1,000回を `performance.now()` で測り、リクエストのエンコード、JS↔Wasm 転送、全操作の再生、JSONデコードまでを含みます。Wasm のコンパイル・初期化、ネイティブ別プロセス、永続化、通信、クライアント描画は含みません。ローカル単体の参考値であり、§11の体感品質やクラウド上の性能を保証しません。
