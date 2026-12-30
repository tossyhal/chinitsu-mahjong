import ael
import ael.ref
import ael.impl

ael.Constraint("acceptance_index") {
    title = "受け入れ条件の対応"
    category = "policy"
    scope = [ref.component("client"), ref.component("gateway"), ref.component("table"), ref.component("rules"), ref.component("accounts")]
    statement = "仕様書§10の各試験IDと名称を AEL の要件に一対一で対応させる。"
}
impl.Bind(ref.constraint("acceptance_index")) {
    verified_by = [impl.file(".mise/tasks/spec", "試験IDと名称の一致を照合する。ゲームの合否は対象外。")]
}

ael.Constraint("mvp") {
    title = "友人戦の固定条件"
    category = "policy"
    scope = [ref.component("client"), ref.component("table"), ref.component("rules")]
    statement = "MVP は20秒＋局内40秒、鳴きあり、各100,000点固定。簡易振り返りも含めて答え合わせは提供しない。"
}

impl.Bind(ref.constraint("mvp")) {
    verified_by = [
        impl.file("worker/table/deadlines.test.ts", "基本時間20秒と局内考慮時間40秒の消費・回復を検査する。")
        impl.file("engine/tests/round_calls_and_balances.rs", "チー・ポン・大明槓での実牌の移動を検査する。")
        impl.file("tests/table.test.mjs", "新規対戦と再戦で開始時の持ち点を検査する。")
        impl.file("src/board/Board.test.tsx", "異なる手牌に対する一部の操作ボタンの表示と活性状態を比較する。")
        impl.file("worker/table/seat-view.test.ts", "一部の宣言前表示と精算後表示に、待ち・候補・フリテンなど許可されない補助情報が含まれないことを検査する。")
    ]
}

ael.Constraint("free_plan") {
    title = "無料枠優先"
    category = "resource"
    scope = [ref.component("gateway"), ref.component("table"), ref.component("accounts")]
    statement = "進行卓の予備を引いた残量で新規と再戦を制御する。500 DAU は保証値ではなく検証目標とする。"
}

ael.Invariant("no_hints") {
    title = "判断材料の非開示"
    category = "security"
    scope = [ref.component("client"), ref.component("table"), ref.interface("seat_protocol")]
    statement = "公開条件が等しいなら、宣言前の操作、応答時間、通信、復帰経路から正誤を判別できない。"
}
impl.Bind(ref.invariant("no_hints")) {
    unverified = [impl.Gap { reason = "T02・T03・T05・T12・T14：実卓の通信・復帰後の時間、音、フォーカスと通知の対照は未検証。" }]
}

ael.Invariant("receipt_before_penalty") {
    title = "誤罰の防止"
    category = "security"
    scope = [ref.component("table"), ref.component("table").operation("accept")]
    statement = "権限・世代・期限・所有・形式が正しく、現受付で新規に確定した宣言だけがチョンボの対象になる。"
}
impl.Bind(ref.invariant("receipt_before_penalty")) {
    verified_by = [
        impl.file("worker/table/receipts.test.ts", "不正な権限・選択内容の要求を拒否し、期限切れを処理するほか、同じ確定操作の再送は duplicate として再裁定しないことを検査する。")
        impl.file("worker/table/deadlines.test.ts", "期限の処理順と旧接続世代の棄却を検査する。")
        impl.file("worker/table/hand.wasm.test.mts", "拒否された要求や旧世代のロンで局面が変わらないことを検査する。")
        impl.file("worker/seat-protocol.test.ts", "インメモリ経路で不正な要求を拒否し、同じ確定操作の再送は duplicate として再裁定も再保存もしないことを検査する。")
    ]
    unverified = [impl.Gap { reason = "T12・T16・T17：ローカル試験以外の全組み合わせと、実回線・本番環境での再送・期限・実端末間の引き継ぎ競合は未検証。" }]
}

ael.Invariant("tiles_and_points") {
    title = "実牌と点数の保存"
    category = "safety"
    scope = [ref.component("rules")]
    statement = "索子9種各4枚を重複なく保持し、両者の持ち点と供託の和を200,000点に保つ。"
}
impl.Bind(ref.invariant("tiles_and_points")) {
    verified_by = [
        impl.file("engine/tests/round.rs", "配牌と局内の各操作を通した実牌の枚数と点数を検査する。")
        impl.file("engine/tests/finalization.rs", "各種の残高範囲で供託分配と点数合計の保存を検査する。")
        impl.file("engine/tests/match_play.rs", "流局精算と次局・終了への進行における点数合計を検査する。")
        impl.file("engine/tests/round_calls_and_balances.rs", "チー・ポン・大明槓での実牌の移動と保存を検査する。")
    ]
    unverified = [impl.Gap { reason = "T01・T06〜T08・T15・T19：ローカル試験以外の鳴き・槓を含む全手順と、実環境の実卓・複数局・再接続を通した実牌と点数の保存は未検証。" }]
}

ael.Invariant("commit_before_send") {
    title = "保存前の確定禁止"
    category = "consistency"
    scope = [ref.component("table")]
    statement = "未保存の裁定を通知せず、再起動後も同じ局面・判断期限・終局結果から復帰する。"
}

impl.Bind(ref.invariant("commit_before_send")) {
    unverified = [impl.Gap { reason = "T11・T16・T20・T22・T23：実卓の永続化と配信の境界、戦績反映を含む障害復旧は未検証。" }]
}

ael.Invariant("result_once") {
    title = "戦績の重複禁止"
    category = "consistency"
    scope = [ref.component("accounts")]
    statement = "有効な対戦だけを順番どおり一度反映し、再送によって削除した本人を復活させない。"
}

impl.Bind(ref.invariant("result_once")) {
    verified_by = [
        impl.file("worker/accounts/results.test.ts", "同一対戦の再送、片側の失敗、退会後の照合と無効試合の除外を確認する。")
        impl.file("worker/accounts/finished.test.ts", "両者の反映確認まで席を確保し、再起動と並行再送でも重複しない。")
    ]
    unverified = [impl.Gap { reason = "T13・T20〜T23：退会・復旧後の実サービスでの再照合、独立した戦績回収は未検証。" }]
}

ael.Decision("server_authority") {
    title = "サーバー主導の裁定"
    statement = "牌山と正誤判定をサーバー側に閉じ、宣言前の選択と取消は端末内で完結させる。"
    rationale = "手牌ごとの操作差や、相手の手牌を含む復帰情報で正解を教えないため。"
    governs = [ref.component("client"), ref.component("table"), ref.interface("seat_protocol")]
    motivated_by = [ref.invariant("no_hints"), ref.requirement("t12")]
    rejected_alternatives = { legal_actions = "合法手一覧は表示を隠しても判断補助になる。" }
}

ael.Decision("pure_rules") {
    title = "裁定と入出力の分離"
    statement = "ルール層は通信、ストレージ、実時計に依存せず、乱数の結果も入力として受け取る。"
    rationale = "デプロイ先が変わっても同じ局面と時系列で裁定を再現するため。"
    governs = [ref.component("rules"), ref.component("table")]
    motivated_by = [ref.invariant("tiles_and_points"), ref.requirement("t16")]
}

ael.Decision("disconnect_windows") {
    title = "切断と無操作の区別"
    statement = "接続世代を検証した切断時刻から片側60秒・双方連続10秒を区別し、手動入力の有無で判定しない。"
    rationale = "両者が去った卓を早く解放しつつ、片方の通信断には復帰時間を残す。"
    governs = [ref.component("table").state("presence"), ref.component("table").operation("expire")]
    motivated_by = [ref.requirement("t11"), ref.requirement("t23")]
    rejected_alternatives = { idle_loss = "無操作だけでは切断を立証できない。" }
}

ael.Decision("table_ownership") {
    title = "一卓一所有者"
    statement = "卓の確定状態と期限は一つの Durable Object で管理し、卓間の記録だけを D1 に渡す。"
    rationale = "各操作で外部キャッシュとの同期や共有カウンターの永続化を発生させないため。"
    governs = [ref.component("table"), ref.component("accounts")]
    motivated_by = [ref.constraint("free_plan"), ref.invariant("commit_before_send")]
    rejected_alternatives = { redis = "卓ごとの状態管理が重複し外部障害点も増える。" }
}
