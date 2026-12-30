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

impl.Bind(ref.component("table")) {
    code = [
        impl.file("worker/table/completion.ts", "無効試合の席解放を確認できない場合だけ、終了通知にその旨を加える。")
        impl.symbol("endedSocket", "worker/table/transport.ts")
    ]
}

impl.Bind(ref.requirement("t22")) {
    verified_by = [
        impl.file("worker/table/hand-storage.test.ts", "未提示のまま片側切断期限を迎えた卓を独立照合し、Alarmの消失や同期失敗だけでは無効にしない。")
        impl.file("worker/table/hand.wasm.test.mts", "障害無効で未精算の山を破棄し、局間の精算と確定済みの飛びを維持する。")
        impl.file("worker/accounts/invalid.test.ts", "障害無効の理由を保存し、旧通知や再着席後の再送と区別する。")
        impl.file("worker/accounts/finished.test.ts", "障害無効の応答消失後も新しい席や戦績を更新しない。")
        impl.file("src/client.test.tsx", "サービス障害による無効を受信時と再読込時に案内し、席解放を確認できない間は新規作成の拒否後も理由と対処を示す。")
        impl.file("tests/table.test.mjs", "無効試合の席解放が失敗すると両席の復帰時に通知し、独立巡回後は通常の終了通知に戻って再着席できる。")
    ]
    unverified = [impl.Gap { reason = "双方切断後の再接続と異なり、障害無効と席解放失敗が重なったときの接続中の席への直接通知は実通信で未検証。" }]
}

impl.Bind(ref.requirement("t23")) {
    verified_by = [
        impl.file("worker/accounts/invalid.test.ts", "無効で戦績を更新せず、両者の次の着席を妨げない。")
        impl.file("src/client.test.tsx", "双方切断の無効と席解放の確認待ちを区別し、解放後の更新で案内を消す。")
    ]
}
