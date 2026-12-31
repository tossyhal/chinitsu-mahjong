import ael.ref
import ael.impl

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob("worker/accounts/admission.ts"), impl.glob("worker/accounts/admission.sql"), impl.glob("worker/accounts/capacity.sql"), impl.glob("worker/accounts/next-hand.sql")]
    code = [
        impl.symbol("hasCapacity", "worker/accounts/admission.ts")
        impl.symbol("admitStart", "worker/accounts/admission.ts")
        impl.symbol("reserveNextHand", "worker/accounts/admission.ts")
        impl.symbol("isGuestCapacityError", "worker/accounts/admission.ts")
        impl.symbol("isRoomCapacityError", "worker/accounts/admission.ts")
        impl.symbol("isRematchCapacityError", "worker/accounts/admission.ts")
        impl.file("worker/accounts/next-hand.sql", "両席の予約に対応する局間受付と次局数を一括で記録し、開始とは別に日付を更新する。")
        impl.file("worker/accounts/capacity.sql", "日次の開始受付数と予約ごとの計上を一括で更新する。")
    ]
    verified_by = [impl.file("worker/accounts/capacity-errors.test.ts", "ゲスト・待機室・再戦の容量エラー判定規則が互いに区別されることを検査する。")]
}

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob(".mise/tasks/db-local"), impl.glob("worker/accounts/migrations.txt"), impl.glob("worker/accounts/migrations.ts"), impl.glob("tests/account-fixtures.ts")]
    code = [
        impl.file("worker/accounts/migrations.txt", "移行SQLファイルを適用順に列挙する。")
        impl.symbol("loadMigrations", "worker/accounts/migrations.ts")
        impl.symbol("stageMigrations", "worker/accounts/migrations.ts")
        impl.file(".mise/tasks/db-local", "ローカルD1コマンドの実行前にローカル用の移行ファイルを一時配置する。")
        impl.file("tests/account-fixtures.ts", "アカウント試験向けに段階的な移行の適用とSQLiteアダプターを提供する。")
    ]
    verified_by = [
        impl.file("tests/account-fixtures.ts", "アカウント試験で使うSQLiteアダプターと段階的な移行のフィクスチャを提供する。")
        impl.file("worker/accounts/migrations.txt", "フィクスチャと一時配置の試験で使う適用順の移行一覧を提供する。")
        impl.file("worker/accounts/migrations.ts", "移行試験で検査する共通の検証・一時配置ヘルパーを提供する。")
        impl.file("worker/accounts/migrations.test.ts", "一時配置の順序・SQLバイト列・不正入力の拒否と試験用の段階別移行を検査する。")
        impl.file("worker/accounts/rematch.test.ts", "ローカル移行を適用したSQLiteで再戦の処理を検証する。")
        impl.file("worker/accounts/trial-budget.test.ts", "ローカル移行後の試遊予算の更新と上限判定を検証する。")
        impl.file("worker/accounts/beta-capacity.test.ts", "試遊予算の移行後に公開βの受付上限と計上を検証する。")
        impl.file("worker/accounts/usage-guard.test.ts", "公開βの上限移行後に利用量監視の受付制御を検証する。")
        impl.file("worker/accounts/beta-release.test.ts", "先行する各移行段階の後に公開βの開始・再開条件を検証する。")
        impl.file("worker/accounts/resume-receipts.test.ts", "Apply the beta receipt migration in SQLite and exercise the actual receipt statements.")
        impl.file("worker/accounts/guests.test.ts", "共通のSQLiteアダプターを使ってゲスト登録・認証・名前変更を検証する。")
        impl.file("tests/table.test.mjs", "隔離した卓の統合試験フィクスチャでローカル移行を適用する。")
    ]
}

impl.Bind(ref.component("accounts").operation("authorize")) {
    code = [
        impl.symbol("admit", "worker/accounts/admission.ts")
        impl.file("worker/accounts/admission.sql", "本人と種別ごとに最新の分と受付回数だけを残し、本人削除時に消す。")
    ]
    verified_by = [impl.file("worker/accounts/admission.test.ts", "SQLiteで部屋作成・招待確認と参加・接続の独立枠、別接続の競合、照合失敗、分境界と超過・旧窓での更新抑止を検証する。")]
    unverified = [impl.Gap { reason = "本番D1の計上行数、Gatewayでの照合順、頻度上限の実運用での妥当性はこの試験の対象外。" }]
}

impl.Bind(ref.component("gateway").operation("admit")) {
    verified_by = [impl.file("worker/room-gateway.test.ts", "部屋の作成と準備で枠不足と他の障害を区別し、内部の残量やエラーを返さない。")]
}

impl.Bind(ref.component("table")) {
    code = [
        impl.file("worker/table/room.ts", "両席の準備が揃った時に開始枠を確保し、保存済みの開始を復旧する際には再計上しない。次局の集計は非同期に行う。")
        impl.file("worker/table/hand.ts", "次局の配牌直前に局間受付IDとイベント入口時刻を渡す。")
    ]
}

impl.Bind(ref.constraint("free_plan")) {
    verified_by = [
        impl.file("worker/accounts/admission.test.ts", "日次対戦数・同時卓数と資源別の模擬残量から新規受付の可否を判定し、500 DAUの計画値と局ごとの保存行数の試算を比較する。")
        impl.file("worker/accounts/capacity.test.ts", "日次と同時卓の上限、資源別の次局予備、日付の切替と予算・次局数変更時の書き込み条件を検査する。")
        impl.file("worker/accounts/rematch.test.ts", "模擬予算で日次・同時卓・次局予備の不足時に再戦を止め、成立時は開始枠を1回だけ確保する。")
    ]
    unverified = [impl.Gap { reason = "実サービスの残量取得と停止基準、本番D1での再戦時の枠確保と受付・索引の計上行数は未検証。次局集計の遅延や欠落を補う予備量は未確定。集計が遅れても配牌・精算を待たせないことは隔離環境の手動検証のみ。" }]
}

impl.Bind(ref.requirement("t11")) {
    verified_by = [impl.file("worker/accounts/resume-receipts.test.ts", "Retain admitted receipt evidence through a lost response and later resolution.")]
}

impl.Bind(ref.requirement("t16")) {
    verified_by = [impl.file("worker/accounts/resume-receipts.test.ts", "Preserve the received timestamp and reject impossible receipt chronology.")]
}

impl.Bind(ref.requirement("t17")) {
    verified_by = [impl.file("worker/accounts/resume-receipts.test.ts", "Reject stale sessions, generations and different explicit disconnect episodes.")]
}

impl.Bind(ref.requirement("t23")) {
    verified_by = [
        impl.file("worker/accounts/resume-receipts.test.ts", "Fence each candidate disconnect against delayed registration for its seat and generation.")
        impl.file("worker/accounts/absence-observations.test.ts", "Retain the earliest observation for each recorded seat generation.")
        impl.file("worker/table/room.wasm.test.mts", "Restore the first observed absence after failed table saves; never record a loss when the order of absences or resumes cannot be proven.")
    ]
    unverified = [impl.Gap { reason = "If both the D1 observation and the table save fail, the first absence time is lost and the grace period starts at the next detection." }]
}

impl.Bind(ref.requirement("t22")) {
    verified_by = [
        impl.file("worker/accounts/admission.test.ts", "模擬残量で作成・開始・再戦を止め、進行卓の復帰を優先する。")
        impl.file("worker/accounts/capacity.test.ts", "複数接続からの作成・開始・次局計上の競合、応答消失、同じ両席の再送と別予約への交代を照合する。")
        impl.file("worker/table/hand.wasm.test.mts", "手動・期限での次局移行、保存後の復帰、切断・引き分けとの競合で予備の計上対象を確認する。")
        impl.file("tests/table.test.mjs", "模擬予算で部屋の作成と対戦の開始を止め、準備の再試行・進行中の復帰と精算、再局後の新規制限と集計障害時の続行を実通信で確認する。")
        impl.file("src/client.test.tsx", "新規受付の停止を通信障害と区別して案内し、同じ待機室で準備をやり直せる。")
    ]
    unverified = [impl.Gap { reason = "開始受付後に卓の保存前後で停止した場合の再送・巡回復旧は、隔離環境の手動検証のみ。既存卓の保存障害・戦績回収・続行不能卓の無効化・席解放はこの試験の対象外。" }]
}
