import ael.ref
import ael.impl

impl.Bind(ref.component("table")) {
    owns = [impl.glob("worker/table/deadlines.ts")]
}

impl.Bind(ref.component("table").operation("expire")) {
    code = [
        impl.symbol("nextDeadline", "worker/table/deadlines.ts")
        impl.symbol("adjudicate", "worker/table/deadlines.ts")
        impl.symbol("markSettled", "worker/table/deadlines.ts")
    ]
    verified_by = [impl.file("worker/table/deadlines.test.ts", "T09・T11・T16・T23：判断と切断の論理期限、同時到来、遅延と終局の優先順。 Failed resume preserves deadline and result precedence.")]
    unverified = [impl.Gap { reason = "実卓での時間切れ後の永続化・物理アラームとの統合は未試験。" }]
}

impl.Bind(ref.component("table").operation("presence_changed")) {
    code = [
        impl.symbol("adjudicate", "worker/table/deadlines.ts")
        impl.symbol("mayAdmitResume", "worker/table/deadlines.ts")
        impl.symbol("shouldMarkFailedResume", "worker/table/deadlines.ts")
    ]
    verified_by = [impl.file("worker/table/deadlines.test.ts", "T11・T17・T22・T23：世代交代、片側60秒と双方連続10秒、元の期限の復元。通常の切断通知と、期限までの接続を証明できない障害を区別する。 A valid reconnect clears the failed resume marker without extending the original deadline. Failed resume eligibility is checked before and after presentation, including identity and deadline boundaries. Beta receipt eligibility follows the original single and both-missing deadlines; an unconfirmed both-missing resume retains its original absence, while a confirmed close is ordinary.")]
    unverified = [impl.Gap { reason = "接続の検出、認証済み世代の一括保存と再送は未試験。" }]
}

impl.Bind(ref.requirement("t22")) {
    verified_by = [impl.file("worker/table/deadlines.test.ts", "片側の期限の1ms前・同時・1ms後に現世代の接続が存在しない場合、双方不在の開始と障害無効を区別する。 A failed resume before presentation remains a service failure after recovery.")]
}

impl.Bind(ref.component("table").operation("accept")) {
    code = [impl.symbol("adjudicate", "worker/table/deadlines.ts")]
    verified_by = [impl.file("worker/table/deadlines.test.ts", "T16・T17：受付時刻、接続世代、局面版と席ごとの受付の照合。")]
    unverified = [impl.Gap { reason = "受付済み操作の保持期間・容量、再起動後の再送は実際の卓では未検証。" }]
}
