import ael.ref
import ael.impl

impl.Bind(ref.component("table")) {
    owns = [impl.glob("worker/table/seat-view.ts")]
}

impl.Bind(ref.component("table").operation("render_seat")) {
    code = [impl.symbol("seatView", "worker/table/seat-view.ts")]
    verified_by = [
        impl.file("worker/table/seat-view.test.ts", "T01〜T04・T12：本人だけの実牌ID、公開局面、未精算流局と精算後の開示を両席で照合する。"),
        impl.file("worker/seat-protocol.test.ts", "両席の席別表示を生成し、手番席のスナップショットをクライアント経路へ配信することを検査する。"),
    ]
    unverified = [impl.Gap { reason = "保存後の通知、差分生成、再接続時の復元、エラー応答とログは実際の卓では未試験。" }]
}

impl.Bind(ref.component("table").operation("accept")) {
    verified_by = [impl.file("worker/seat-protocol.test.ts", "クライアントの確定打牌を一度だけ受理し、旧世代・無権限・矛盾する要求を拒否することを検査する。")]
}

impl.Bind(ref.invariant("no_hints")) {
    verified_by = [
        impl.file("worker/table/seat-view.test.ts", "非公開状態だけが異なる席別JSONの内容と長さを比較する。")
        impl.file("worker/table/delivery.test.ts", "流局時に先に申告した席だけを通知先に選ぶことを検査する。")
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
        impl.file("worker/seat-protocol.test.ts", "インメモリ経路での打牌を通し、席別表示の非公開性と不正要求の拒否、同じ確定操作の再送が duplicate となり再裁定も再保存もされないことを検査する。"),
    ]
    unverified = [impl.Gap { reason = "認証済みの接続、送信・差分・再送、障害復旧やログを含む実通信は未試験。" }]
}
