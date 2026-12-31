import ael.impl
import ael.ref

impl.Bind(ref.component("table")) {
    owns = [impl.glob("worker/table/hand.ts"), impl.glob("worker/table/hand-model.ts"), impl.glob("worker/table/round-engine.ts")]
    code = [
        impl.symbol("createHandFlow", "worker/table/hand.ts")
        impl.symbol("createTableEngine", "worker/table/round-engine.ts")
        impl.symbol("countRound", "worker/table/hand-model.ts")
        impl.symbol("unpresented", "worker/table/hand-model.ts")
    ]
    verified_by = [
        impl.file("worker/table/hand.wasm.test.mts", "配牌・確定操作・期限と実Wasmの局再生を接続し、保存した状態を席別に表示する。")
        impl.file("worker/table/round-engine.wasm.test.mts", "Exercise table-owned Wasm recovery through existing hand flows.")
    ]
}

impl.Bind(ref.component("table").operation("commit")) {
    code = [
        impl.symbol("createHandFlow", "worker/table/hand.ts")
        impl.file("worker/table/hand.ts", "Resolve disconnect fences before saving losses or decisive service failures, and replay held presence through the same flow. Fence critical both-missing expiry, including during presentation.")
    ]
    verified_by = [
        impl.file("worker/table/hand.wasm.test.mts", "再送・保存失敗・時間切れ・精算後の山破棄をJSON保存のテストで確認する。")
        impl.file("worker/table/room.wasm.test.mts", "A failed fence holds provisional losses and decisive service failures until the original event can be retried, including loss during action presentation; an unproven unpresented loss remains a service failure. Hold an unconfirmed both-missing resume instead of defeating its peer during presentation.")
    ]
    unverified = [impl.Gap { reason = "本番環境での保存と通知、障害保留の照合・無効化は未試験。" }]
}

impl.Bind(ref.component("table").operation("presence_changed")) {
    code = [impl.symbol("createHandFlow", "worker/table/hand.ts")]
    verified_by = [impl.file("worker/table/hand.wasm.test.mts", "切断・復帰で現世代の接続だけを更新し、時間切れなら自動操作と元の通知を一括保存する。")]
    unverified = [impl.Gap { reason = "実接続の切断検出、認証・席照合、世代交代後の実通信と再送は対象外。" }]
}

impl.Bind(ref.component("table").operation("expire")) {
    code = [impl.symbol("createHandFlow", "worker/table/hand.ts")]
    verified_by = [impl.file("worker/table/hand.wasm.test.mts", "判断期限と切断期限の同時到来・時差到来を、接続通知・操作・アラームから実Wasmで裁定する。")]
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
impl.Bind(ref.requirement("t08")) {
    verified_by = [impl.file("worker/table/hand.wasm.test.mts", "最終打牌後の同時申告、強制開示、両者虚偽、3形式の進行と合意期限を確認する。")]
}
impl.Bind(ref.requirement("t09")) {
    verified_by = [
        impl.file("worker/table/deadlines.test.ts", "基本時間と考慮時間、復帰と次局での持ち時間を確認する。")
        impl.file("worker/table/hand.wasm.test.mts", "申告と局間の自動進行、遅延、期限と手動操作の競合を確認する。")
    ]
}
impl.Bind(ref.requirement("t15")) {
    verified_by = [
        impl.file("engine/tests/match_play.rs", "親聴牌止めと虚偽申告による再局、飛びの優先順位を確認する。")
        impl.file("worker/table/hand.wasm.test.mts", "オーラスでの子の虚偽で同じ親・本場の新局IDへ進み、負点なら終了する。")
    ]
}
impl.Bind(ref.requirement("t11")) {
    verified_by = [
        impl.file("worker/table/hand.wasm.test.mts", "片側切断の59秒・60秒境界と重複通知で山・受付・期限が変わらないことを確認する。")
        impl.file("worker/table/round-engine.wasm.test.mts", "Recover a saved hand after a Wasm host failure without changing the saved state.")
    ]
}
impl.Bind(ref.requirement("t12")) {
    verified_by = [impl.file("worker/table/hand.wasm.test.mts", "他席や旧世代の操作、復帰時の不整合・余分な属性と未提示状態を検証する。")]
}
impl.Bind(ref.requirement("t16")) {
    verified_by = [impl.file("worker/table/hand.wasm.test.mts", "遅延アラーム・保存遅延でも次の判断を短縮せず、未提示からの復元後も切断期限を維持する。判断期限後の接続通知は入口時刻で再裁定する。")]
    unverified = [impl.Gap { reason = "実卓の永続化と通知の間の障害や、実通信での期限境界は未試験。" }]
}
impl.Bind(ref.requirement("t17")) {
    verified_by = [impl.file("worker/table/hand.wasm.test.mts", "同じ受付で引き継ぎ後の旧世代の誤ロン・切断・自動復帰を退け、新世代の操作を一度だけ受理する。")]
}
impl.Bind(ref.requirement("t20")) {
    verified_by = [impl.file("worker/table/round-engine.wasm.test.mts", "A failed action is not committed; saved surrender balances recover without duplicate settlement.")]
}
impl.Bind(ref.requirement("t22")) {
    verified_by = [
        impl.file("worker/table/hand.wasm.test.mts", "復帰の保存前後の停止と再読込、未提示時の切断・復帰の保留を確認する。")
        impl.file("worker/table/round-engine.wasm.test.mts", "Recreate a failed Wasm instance for later replay or finalization without retrying the failing call.")
    ]
}
impl.Bind(ref.requirement("t23")) {
    verified_by = [impl.file("worker/table/hand.wasm.test.mts", "双方不在10秒の境界、復帰・再切断、片側満了との競合、終了後の通知を検証する。")]
}
