import ael.impl
import ael.ref

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob("worker/accounts/recovery.ts"), impl.glob("worker/accounts/recovery.sql")]
    code = [
        impl.symbol("nextRecoveryBatch", "worker/accounts/recovery.ts")
        impl.file("worker/accounts/recovery.sql", "席予約を巡回する再開位置を保持する。")
    ]
    verified_by = [impl.file("worker/accounts/recovery.test.ts", "未確定・確定済みの予約を件数制限付きで繰り返し取得する。")]
}

impl.Bind(ref.component("gateway")) {
    verified_by = [impl.file("worker/index.test.ts", "定期照合は公開HTTP経路を持たず、1件の障害で他卓の処理を止めない。")]
}

impl.Bind(ref.component("table")) {
    owns = [impl.glob("worker/table/hand-recovery.ts")]
    code = [impl.symbol("resumeHand", "worker/table/hand-recovery.ts")]
    verified_by = [impl.file("worker/table/hand-recovery.test.ts", "Verify recovery order, inspection, and failure boundaries.")]
}

impl.Bind(ref.flow("recovery")) {
    code = [
        impl.file("worker/index.ts", "scheduledで予約を巡回し、各卓に照合を依頼する。")
        impl.file("worker/table/room.ts", "卓内で現在の予約と保存状態を照合し、確定・解放・終了の再送を行う。")
        impl.file("worker/table/hand-recovery.ts", "Alarmの再設定、同期後の再開と未提示の期限の照合を行う。")
        impl.symbol("createHandStorage", "worker/table/hand-storage.ts")
        impl.file("worker/table/hand.ts", "未提示のまま公正な続行ができなくなった場合に限って障害無効にする。")
    ]
    verified_by = [
        impl.file("tests/table.test.mjs", "ローカルのscheduledから卓を呼び、戦績と無効通知を再送する。")
        impl.file("worker/table/hand-recovery.test.ts", "Verify recovery order, inspection, and failure boundaries.")
    ]
}

impl.Bind(ref.invariant("result_once")) {
    verified_by = [impl.file("tests/table.test.mjs", "登録前後の障害から巡回で復旧しても勝敗を各1件だけ記録し、無効試合は除外する。")]
}

impl.Bind(ref.requirement("t10")) {
    verified_by = [impl.file("tests/table.test.mjs", "退出保存後に解放が失敗した席を回収し、再入室した席を維持する。")]
}
impl.Bind(ref.requirement("t11")) {
    verified_by = [impl.file("tests/table.test.mjs", "D1の障害を解消した後、再接続なしで保存済みの結果を反映する。")]
}
impl.Bind(ref.requirement("t20")) {
    verified_by = [impl.file("tests/table.test.mjs", "未到着と卓保存済みの予約を区別し、戦績反映前後の停止から重複なく復旧する。")]
}
impl.Bind(ref.requirement("t22")) {
    unverified = [impl.Gap { reason = "実サービスでの定期実行、失効・削除の照合、保存の破損や広域障害からの復旧は未検証。" }]
    verified_by = [
        impl.file("worker/index.test.ts", "応答失敗を他の卓から分離する。")
        impl.file("tests/table.test.mjs", "Alarmとは別に戦績と無効試合の席を回収し、進行中の席は待機期限だけで解放しない。")
    ]
}
