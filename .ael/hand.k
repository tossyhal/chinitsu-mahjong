import ael.impl
import ael.ref

impl.Bind(ref.component("table")) {
    owns = [impl.glob("worker/table/hand.ts")]
    code = [impl.symbol("createHandFlow", "worker/table/hand.ts")]
    verified_by = [impl.file("worker/table/hand.wasm.test.mts", "配牌・確定操作・期限と実Wasmの局再生を接続し、保存した状態を席別に表示する。")]
}

impl.Bind(ref.component("table").operation("commit")) {
    code = [impl.symbol("createHandFlow", "worker/table/hand.ts")]
    verified_by = [impl.file("worker/table/hand.wasm.test.mts", "再送・保存失敗・時間切れ・精算後の山破棄をJSON保存のテストで確認する。")]
    unverified = [impl.Gap { reason = "実卓での保存と通知、障害保留の照合・無効化、局間・対戦の終了処理、保存形式の移行は未試験。" }]
}

impl.Bind(ref.requirement("t01")) {
    verified_by = [impl.file("worker/table/hand.wasm.test.mts", "実Wasmの配牌から席別表示、応答・摸牌・精算まで保存則を確認する。")]
}
impl.Bind(ref.requirement("t02")) {
    verified_by = [impl.file("worker/table/hand.wasm.test.mts", "同一の公開履歴で5操作の直前の相手向け局面・期限を比較し、正誤ツモの精算まで照合する。")]
}
impl.Bind(ref.requirement("t03")) {
    verified_by = [impl.file("worker/table/hand.wasm.test.mts", "同じロン入力で正誤を精算し、同一操作の再送では書き込まない。")]
}
impl.Bind(ref.requirement("t04")) {
    verified_by = [impl.file("worker/table/hand.wasm.test.mts", "リーチ宣言と正誤ロン・見送り・誤チーの12通りで裁定と残高を照合する。")]
}
impl.Bind(ref.requirement("t16")) {
    verified_by = [impl.file("worker/table/hand.wasm.test.mts", "遅延アラーム・保存遅延でも次の判断を短縮せず、未提示からの復元後も切断期限を維持する。")]
    unverified = [impl.Gap { reason = "実卓の永続化と通知の間の障害や、実通信での期限境界は未試験。" }]
}
impl.Bind(ref.requirement("t12")) {
    verified_by = [impl.file("worker/table/hand.wasm.test.mts", "他席や旧世代の操作、復帰時の不整合・余分な属性と未提示状態を検証する。")]
}
