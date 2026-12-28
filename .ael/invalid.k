import ael.ref
import ael.impl

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob("worker/accounts/invalid.ts"), impl.glob("worker/accounts/invalid.sql")]
    code = [
        impl.symbol("releaseInvalid", "worker/accounts/invalid.ts")
        impl.symbol("invalidNotice", "worker/accounts/invalid.ts")
        impl.file("worker/accounts/invalid.sql", "無効の通知を保存し、該当する席予約を同時に解放する。")
    ]
    verified_by = [impl.file("worker/accounts/invalid.test.ts", "無効の理由を本人と対象卓に限って返し、別の予約を解放せず、途中の失敗を一括で戻す。")]
}

impl.Bind(ref.requirement("t23")) {
    verified_by = [impl.file("worker/accounts/invalid.test.ts", "無効で戦績を更新せず、両者の次の着席を妨げない。")]
}
