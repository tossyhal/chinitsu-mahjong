import ael.impl
import ael.ref

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob("worker/accounts/finished.ts"), impl.glob("worker/accounts/finished.sql")]
    code = [
        impl.symbol("finishedNotice", "worker/accounts/finished.ts")
        impl.file("worker/accounts/finished.sql", "本人の直近結果を残して対象の予約だけを解放し、無効の通知と入れ替える。")
    ]
    verified_by = [impl.file("worker/accounts/finished.test.ts", "通知の本人・卓・閲覧期限と再着席後の旧予約、退会後の再送を照合する。")]
}

impl.Bind(ref.component("accounts").operation("record_result")) {
    code = [impl.symbol("finishMatch", "worker/accounts/finished.ts")]
    verified_by = [impl.file("worker/accounts/finished.test.ts", "全結果と予約を照合し、戦績・席解放の各段階で応答消失や途中停止から復旧する。")]
}

impl.Bind(ref.component("rules").operation("settle")) {
    code = [
        impl.symbol("finalize", "engine/src/round.rs")
        impl.symbol("ValidatedBalances", "engine/src/round.rs")
        impl.symbol("ValidatedBalances::bankrupt", "engine/src/round.rs")
        impl.symbol("ValidatedBalances::finalize", "engine/src/round.rs")
        impl.symbol("validate_balances", "engine/src/round.rs")
        impl.symbol("evaluate_finalization", "engine-wasm/src/lib.rs")
    ]
    verified_by = [
        impl.file("engine/tests/finalization.rs", "終了時の供託分配と点数保存、負点の席を検査する。")
        impl.file("engine/tests/round_calls_and_balances.rs", "残高の妥当性検査、供託分配時の桁あふれと飛び優先の進行順を検査する。")
        impl.file("engine/src/match_play.rs", "単体試験で続行・終了判定の前に不正な残高を拒否することを検査する。")
        impl.file("engine-wasm/tests/finalization.rs", "最終残高の入力長を照合する。")
        impl.file("engine-wasm/tests/wasm.test.mjs", "精算後の飛びと残供託の分配をネイティブと実Wasmで比較する。")
    ]
}

impl.Bind(ref.component("client")) {
    code = [
        impl.symbol("SurrenderBoard", "src/board/SurrenderBoard.tsx")
        impl.symbol("surrenderTransition", "src/board/surrender.ts")
        impl.symbol("isMatchResult", "src/result/protocol.ts")
        impl.symbol("Result", "src/result/Result.tsx")
        impl.file("src/result/result.css", "対戦結果、最終成績表、再戦と戦績反映の配置。")
    ]
    verified_by = [
        impl.file("src/board/Surrender.test.tsx", "確認中に接続や局面が変わると降参を取り消す。")
        impl.file("src/board/surrender-channel.test.tsx", "現接続での降参を一度だけ送り、復帰時に再送しない。")
        impl.file("src/result/Result.test.tsx", "勝敗・両者の最終点・収支・回数・時間と戦績反映待ちを表示する。")
        impl.file("src/result/Appearance.test.tsx", "最終成績表の行見出しと狭い画面用の項目名を確認する。")
    ]
}

impl.Bind(ref.requirement("t07")) {
    verified_by = [
        impl.file("engine/tests/match_play.rs", "当局の供託だけを返却し、過去の供託と本場を再局に引き継ぐ。")
        impl.file("engine-wasm/tests/wasm.test.mjs", "当局のリーチ棒を返却後に0点なら続行、負点なら飛びと判定する。")
        impl.file("worker/table/hand.wasm.test.mts", "チョンボ後の0点と飛びを区別し、飛びの後の降参は無効にする。")
    ]
}
impl.Bind(ref.requirement("t08")) {
    verified_by = [
        impl.file("engine/tests/finalization.rs", "対戦終了時の残供託を同点なら折半する。")
        impl.file("engine/tests/match_play.rs", "両者虚偽の相殺、連荘とオーラス、同点と合意引き分けを確認する。")
        impl.file("tests/table.test.mjs", "両席の流局申告と3モードの引き分け終了を実通信で確認する。")
    ]
}
impl.Bind(ref.requirement("t20")) {
    verified_by = [
        impl.file("worker/accounts/finished.test.ts", "勝・敗・勝の再送と最高連勝、古い予約で新しい席を解放しないことを確認する。")
        impl.file("worker/table/hand-storage.test.ts", "旧形式の現局を移行し、降参と戦績再送の予約を一括で保存して再起動での再裁定を防ぐ。")
        impl.file("worker/table/hand.wasm.test.mts", "未精算局を取り消し、切断や飛びが確定した後は降参で覆さない。")
        impl.file("tests/table.test.mjs", "ローカルD1と卓で精算後の降参、席解放失敗時の次戦保留、再接続と再着席を検証する。")
        impl.file("src/client.test.tsx", "戦績反映の保留、手動更新、結果の再表示と遅着を確認する。再接続で結果だけを受け取ったときは切断前の局間の精算を表示せず、受信済みの最終局の精算は通知前の切断や戦績反映後も維持する。")
    ]
    unverified = [impl.Gap { reason = "本番障害、複数局・再戦をまたぐ競合、版更新とバックアップ復旧は未検証。" }]
}
