import ael.impl
import ael.ref

impl.Bind(ref.component("table")) {
    owns = [impl.glob("worker/table/hand-storage.ts"), impl.glob("worker/table/hand-snapshot.ts")]
    code = [
        impl.symbol("createHandStorage", "worker/table/hand-storage.ts")
        impl.file("worker/table/hand-storage.ts", "Confirm a resumed generation and queue its snapshot in one synchronous transaction.")
        impl.symbol("readHandSnapshot", "worker/table/hand-snapshot.ts")
    ]
    verified_by = [
        impl.file("worker/table/hand-storage.test.ts", "Node SQLite で現局の一行保存、20回の二段保存の更新行数と物理予約の再利用を確認する。 Persist the failed resume marker across restart, timely reconnect, and the original deadline.")
        impl.file("worker/table/room.wasm.test.mts", "Exercise confirmation rollback and queued snapshots with SQLite and simulated socket and output gate failures.")
        impl.file("worker/table/hand-snapshot.test.ts", "旧形式スナップショットの読み込みと、受付履歴と再生履歴の独立性を検査する。 Validate pending resumes, original both-missing starts and minimal held presence events against their saved connections.")
    ]
}

impl.Bind(ref.component("table").operation("commit")) {
    code = [impl.symbol("createHandStorage", "worker/table/hand-storage.ts")]
    verified_by = [impl.file("worker/table/hand-storage.test.ts", "現局の形式・ルール版、処理済み操作、未提示と受付開始、保存失敗時の復元を検査する。 Reject result timestamps before match start without changing the saved hand.")]
    unverified = [impl.Gap { reason = "本番DOの永続化・出力ゲートと配信、実運用中の形式移行、独立した障害照合は対象外。" }]
}

impl.Bind(ref.invariant("commit_before_send")) {
    verified_by = [impl.file("worker/table/hand-storage.test.ts", "SQLiteの書込・同期と通知準備の失敗時に未保存の判断を通知しない。復元時に残り考慮時間と合わない期限を拒否する。")]
}

impl.Bind(ref.requirement("t11")) {
    verified_by = [impl.file("worker/table/hand-storage.test.ts", "局面の保存後にアダプターを再生成し、接続世代と元の受付・期限を再読込する。")]
}
impl.Bind(ref.requirement("t16")) {
    verified_by = [impl.file("worker/table/hand-storage.test.ts", "保存・通知準備の後に起算し、早い予約では判断を更新せず、切断期限を優先する。")]
}
impl.Bind(ref.requirement("t17")) {
    verified_by = [impl.file("worker/table/hand-storage.test.ts", "世代交代後も同じ局面版・確定済み操作を復元し、旧世代の入力と現世代の再送を区別する。")]
}
impl.Bind(ref.requirement("t22")) {
    verified_by = [impl.file("worker/table/hand-storage.test.ts", "模擬Alarmの登録失敗で一括保存を戻し、未提示中の切断期限到来は敗北でなく保留する。")]
}
impl.Bind(ref.requirement("t23")) {
    verified_by = [impl.file("worker/table/hand-storage.test.ts", "未提示中も双方の切断を保存し、10秒での無効確定後は現局の判断を再予約しない。")]
}
