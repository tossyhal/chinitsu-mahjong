import ael.ref
import ael.impl

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob("worker/accounts/rematch.sql"), impl.glob("worker/accounts/rematch.ts")]
    code = [
        impl.file("worker/accounts/rematch.sql", "有効試合の戦績反映・席解放の確定時に終了通知とは別の再戦受付を作り、同意状態と破棄条件を管理する。")
        impl.symbol("rematchState", "worker/accounts/rematch.ts")
        impl.symbol("respondToRematch", "worker/accounts/rematch.ts")
    ]
}

impl.Bind(ref.requirement("t10")) {
    verified_by = [impl.file("worker/accounts/rematch.test.ts", "戦績反映完了から60秒未満の双方同意で同形式の2席を確保し、60秒到達・別卓着席・辞退・無効試合では開始しないことをSQLiteで確認する。")]
    unverified = [impl.Gap { reason = "再戦のAPI・卓での開始・画面操作はこの試験の対象外。" }]
}

impl.Bind(ref.requirement("t17")) {
    verified_by = [impl.file("worker/accounts/rematch.test.ts", "旧セッションの同意を引き継がず、別の対戦向けの同意・辞退を拒否する。")]
}

impl.Bind(ref.requirement("t20")) {
    verified_by = [impl.file("worker/accounts/rematch.test.ts", "反映の遅れと終了通知の回収を再戦の期限と区別し、再送で受付を延長・復活させない。")]
}

impl.Bind(ref.requirement("t21")) {
    verified_by = [impl.file("worker/accounts/deletion.test.ts", "退会時に再戦受付も破棄し、戦績の遅延再送で復活させない。")]
}

impl.Bind(ref.requirement("t22")) {
    verified_by = [impl.file("worker/accounts/rematch.test.ts", "再戦の2席目や計上に失敗した場合に全体を戻し、再送で1回だけ成立させる。期限切れの再戦受付を巡回で回収する。")]
}
