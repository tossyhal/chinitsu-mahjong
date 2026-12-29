import ael.impl
import ael.ref

impl.Bind(ref.component("accounts")) {
    code = [impl.symbol("roomHasSeats", "worker/accounts/seats.ts")]
    verified_by = [impl.file("tests/table.test.mjs", "待機室から退出した参加者の予約がD1に残る場合も、席解放を確認する。")]
}
impl.Bind(ref.flow("recovery")) {
    code = [
        impl.file("worker/table/room.ts", "席解放前に再試行を予約し、終了処理後に卓を清掃する。")
        impl.file("worker/table/hand-storage.ts", "卓の保存領域を削除し、読み取りだけで現局の表を作り直さない。")
    ]
    verified_by = [
        impl.file("worker/table/hand-storage.test.ts", "卓の削除失敗と応答消失を区別し、保存済みの結果と再試行予約を検査する。")
        impl.file("tests/table.test.mjs", "ローカルの卓の保存行数を、席解放の失敗中と成功後で比較する。")
    ]
}
impl.Bind(ref.requirement("t10")) {
    verified_by = [impl.file("tests/table.test.mjs", "部屋主が削除した待機室は、退出処理が中断した相手の予約を解放してから回収する。")]
}
impl.Bind(ref.requirement("t20")) {
    verified_by = [impl.file("tests/table.test.mjs", "戦績反映の保留中は部屋と現局を残し、解放後は清掃してD1から結果を再表示する。")]
}
impl.Bind(ref.requirement("t22")) {
    verified_by = [impl.file("worker/table/hand-storage.test.ts", "卓の清掃失敗後に結果を復元でき、成功後は再起動しても現局を再生成しない。")]
}
impl.Bind(ref.requirement("t23")) {
    verified_by = [impl.file("tests/table.test.mjs", "双方切断時の席解放失敗から独立照合で復旧した後、卓の保存行を残さない。")]
}
