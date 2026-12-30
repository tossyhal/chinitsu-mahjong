import ael.ref
import ael.impl

impl.Bind(ref.component("table")) {
    owns = [impl.glob("worker/table/seat-view.ts")]
}

impl.Bind(ref.component("table").operation("render_seat")) {
    code = [impl.symbol("seatView", "worker/table/seat-view.ts")]
    verified_by = [
        impl.file("worker/table/seat-view.test.ts", "T01〜T04・T12：本人だけの実牌ID、公開局面、未精算流局と精算後の開示を両席で照合する。"),
        impl.file("worker/seat-protocol.test.ts", "Projects both seats and delivers the active seat's snapshot to the client channel."),
    ]
    unverified = [impl.Gap { reason = "保存後の通知、差分生成、再接続時の復元、エラー応答とログは実際の卓では未試験。" }]
}

impl.Bind(ref.component("table").operation("accept")) {
    verified_by = [impl.file("worker/seat-protocol.test.ts", "Accepts the client's confirmed discard once and rejects stale, unauthorized and conflicting requests.")]
}

impl.Bind(ref.invariant("no_hints")) {
    verified_by = [
        impl.file("worker/table/seat-view.test.ts", "非公開状態だけが異なる席別JSONの内容と長さを比較する。")
        impl.file("worker/table/delivery.test.ts", "Checks that the first draw declaration targets only its own seat.")
    ]
}

impl.Bind(ref.requirement("t01")) {
    verified_by = [impl.file("worker/table/seat-view.test.ts", "両席の初回表示で14＋13＋9を確認し、重複した実牌を拒否する。")]
}

impl.Bind(ref.requirement("t02")) {
    verified_by = [impl.file("worker/table/seat-view.test.ts", "ツモ宣言前の対照と和了・誤ツモ後の開示を確認する。")]
}

impl.Bind(ref.requirement("t03")) {
    verified_by = [impl.file("worker/table/seat-view.test.ts", "ロン受付と見送り後の席別表示に候補・フリテンが出ないことを確認する。")]
}

impl.Bind(ref.requirement("t04")) {
    verified_by = [impl.file("worker/table/seat-view.test.ts", "リーチ宣言牌への応答待ちの対照とロン精算後の表示を確認する。")]
}

impl.Bind(ref.requirement("t19")) {
    verified_by = [impl.file("worker/table/seat-view.test.ts", "不採用の搶槓を含む精算を席別の表示情報として受け付けない。")]
}

impl.Bind(ref.requirement("t12")) {
    verified_by = [
        impl.file("worker/table/seat-view.test.ts", "未知の属性、手出し・選択順の非開示と不正入力の拒否を席別表示関数で検証する。"),
        impl.file("worker/seat-protocol.test.ts", "Checks private projections and invalid or duplicate receipts; the discard traverses an in-memory channel."),
    ]
    unverified = [impl.Gap { reason = "認証済みの接続、送信・差分・再送、障害復旧やログを含む実通信は未試験。" }]
}
