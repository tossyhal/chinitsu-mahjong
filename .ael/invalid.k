import ael.ref
import ael.impl

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob("worker/accounts/invalid.ts"), impl.glob("worker/accounts/invalid.sql"), impl.glob("worker/accounts/invalid-reason.sql")]
    code = [
        impl.symbol("releaseInvalid", "worker/accounts/invalid.ts")
        impl.symbol("invalidNotice", "worker/accounts/invalid.ts")
        impl.file("worker/accounts/invalid.sql", "無効の通知を保存し、該当する席予約を同時に解放する。")
        impl.file("worker/accounts/invalid-reason.sql", "双方不在とサービス障害を区別し、旧通知の理由を保持する。")
    ]
    verified_by = [impl.file("worker/accounts/invalid.test.ts", "無効の理由を本人と対象卓に限って返し、別の予約を解放せず、途中の失敗を一括で戻す。")]
}

impl.Bind(ref.requirement("t22")) {
    verified_by = [
        impl.file("worker/table/hand-storage.test.ts", "未提示のまま片側切断期限を迎えた卓を独立照合し、Alarmの消失や同期失敗だけでは無効にしない。")
        impl.file("worker/table/hand.wasm.test.mts", "障害無効で未精算の山を破棄し、局間の精算と確定済みの飛びを維持する。")
        impl.file("worker/accounts/invalid.test.ts", "障害無効の理由を保存し、旧通知や再着席後の再送と区別する。")
        impl.file("worker/accounts/finished.test.ts", "障害無効の応答消失後も新しい席や戦績を更新しない。")
        impl.file("src/client.test.tsx", "サービス障害による無効を受信時と再読込時に案内する。")
    ]
}

impl.Bind(ref.requirement("t23")) {
    verified_by = [impl.file("worker/accounts/invalid.test.ts", "無効で戦績を更新せず、両者の次の着席を妨げない。")]
}
