import ael.ref
import ael.impl

impl.Bind(ref.component("gateway")) {
    owns = [impl.glob("worker/trial.ts"), impl.glob("worker/trial-access.ts")]
    code = [
        impl.file("cloudflare.config.ts", "限定試遊用の入口、静的資産とD1の接続先、巡回をローカル用から分離する。")
        impl.file("worker/trial.ts", "試遊用のHTTP・WebSocket・静的資産の入口を一括で閉鎖または認証する。静的応答に通常用とゲスト確認用の保護ヘッダーを付け、巡回時に予算日付を更新する。")
        impl.symbol("allowsTrial", "worker/trial-access.ts")
    ]
    verified_by = [
        impl.file("worker/trial.test.ts", "試遊の設定、閉鎖と認証後の振り分け、静的資産の埋め込み・読込元・参照元の制限、予算更新と巡回の独立性を検査する。")
        impl.file("worker/trial-access.test.ts", "合成鍵で試遊用ホスト、署名、発行元、宛先と期限を照合する。")
    ]
}

impl.Bind(ref.component("gateway").operation("admit")) {
    unverified = [impl.Gap { reason = "試遊用の実環境でのメール認証、実機でのCSP適用と端末間の接続は単体試験では確認できない。" }]
}

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob("worker/accounts/trial-budget.ts"), impl.glob("worker/accounts/trial-budget.sql")]
    code = [
        impl.file("worker/accounts/trial-budget.sql", "試遊専用のD1に新規受付の予算を設定する。")
        impl.symbol("rollTrialBudget", "worker/accounts/trial-budget.ts")
    ]
}

impl.Bind(ref.constraint("free_plan")) {
    verified_by = [impl.file("worker/accounts/trial-budget.test.ts", "試遊予算の設定と日付の更新、受付停止の維持をSQLiteで検査する。")]
}
