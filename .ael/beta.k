import ael.ref
import ael.impl

impl.Bind(ref.component("client")) {
    code = [
        impl.symbol("verifyGuest", "src/lobby/turnstile.ts")
        impl.file("public/guest-check.html", "ゲストの安全確認中にだけ外部スクリプトを読み込むための専用文書。")
        impl.file("src/lobby/Lobby.tsx", "ゲストの新規発行時だけ安全確認を行い、失敗時は再試行できるようにする。公開βでは発行前に保持期限を示す。")
        impl.file("src/client.ts", "安全確認の結果はゲスト発行のヘッダーだけに送る。βのAPI・接続世代を試遊と分ける。")
        impl.symbol("apiPath", "src/client-session.ts")
        impl.file("vite.config.ts", "βの通信経路を使うかどうかだけをビルド時に渡す。")
    ]
    verified_by = [
        impl.file("src/beta-client.test.tsx", "試遊とβでHTTPとWebSocketの宛先・保存済みの接続世代が混ざらないことを検査する。")
        impl.file("src/guest-turnstile.test.tsx", "トークンの送信範囲と再送防止、招待からの再試行、受付停止の表示を検査する。")
        impl.file("src/lobby/turnstile.test.tsx", "合成応答で確認用フレームの取り外し、エラー・中断・再試行を検査する。")
        impl.file("src/lobby/turnstile-view.test.tsx", "初回だけの案内、試遊とβの期限表示の違いと未設定時の表示を検査する。")
    ]
}

impl.Bind(ref.component("gateway")) {
    owns = [impl.glob("worker/abuse.ts"), impl.glob("worker/usage.ts"), impl.glob(".mise/tasks/usage"), impl.glob("worker/beta.ts"), impl.glob("worker/guarded.ts")]
    code = [
        impl.file(".mise/tasks/usage", "アカウント全体の当日の呼び出し・D1読み書き概算を読み取り専用で照会する。")
        impl.symbol("readUsage", "worker/usage.ts")
        impl.symbol("limitApi", "worker/abuse.ts")
        impl.symbol("verifyGuest", "worker/abuse.ts")
        impl.file("worker/trial.ts", "試遊はAccessを必須とし、自動削除は有効にしない。")
        impl.file("worker/guarded.ts", "静的応答の保護、頻度制限、ゲスト発行時の検証と巡回を試遊・βで共有する。")
        impl.file("worker/beta.ts", "βの限定・公開を識別し、専用DB・卓・Cookieを使う。自動削除は明示設定時に限る。")
        impl.file("cloudflare.config.ts", "試遊とβを排他とし、共用DB・不完全な配信設定を拒否する。")
    ]
    verified_by = [
        impl.file("worker/beta.test.ts", "β専用の設定、認証・保護、ゲストと旧タブの分離、専用DBの識別、復旧と削除の切替を検査する。")
        impl.file("worker/abuse.test.ts", "接続元の欠落・頻度超過・障害、トークンの形式、Siteverifyの応答・宛先・用途と失敗を検査する。")
    ]
}

impl.Bind(ref.component("gateway").operation("admit")) {
    verified_by = [
        impl.file("worker/trial.test.ts", "検証モードでもAccessを必須とし、頻度制限を通った要求だけをゲームに渡す。")
        impl.file("worker/gateway.test.ts", "新規発行はDB照会前に検証し、既存のセッションにはBot対策用のトークンを要求しない。")
    ]
    unverified = [impl.Gap { reason = "実端末でのTurnstileの操作と共有回線での頻度制限、同一ホストでの実配信と切り戻しは合成応答の試験では保証しない。" }]
}

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob("worker/accounts/beta-capacity.sql"), impl.glob("worker/accounts/usage-guard.sql"), impl.glob("worker/accounts/beta-release.sql"), impl.glob("worker/accounts/resume-receipts.sql"), impl.glob("worker/accounts/resume-receipts.ts"), impl.glob("worker/accounts/absence-observations.ts")]
    code = [
        impl.file("worker/accounts/beta-capacity.sql", "ゲストと待機室の新設件数を、各作成と同じSQL文でUTC日ごとに計上する。")
        impl.file("worker/accounts/usage-guard.sql", "停止中と監視失効時は新規ゲスト・部屋作成・開始・再戦同意を書き込み時に拒否する。")
        impl.file("worker/accounts/beta-release.sql", "新設DBの前提を確認して公開βを識別し、当日予算と監視値が不十分なら手動再開を拒否する。")
        impl.file("worker/accounts/resume-receipts.sql", "Require a stopped beta with no reservations; retain existing data and add seat-scoped receipts.")
        impl.symbol("admitResume", "worker/accounts/resume-receipts.ts")
        impl.symbol("resolveDisconnect", "worker/accounts/resume-receipts.ts")
        impl.symbol("readDecisiveResume", "worker/accounts/resume-receipts.ts")
        impl.symbol("readResumeWindow", "worker/accounts/resume-receipts.ts")
        impl.symbol("advanceResumeWindow", "worker/accounts/resume-receipts.ts")
        impl.symbol("recordAbsences", "worker/accounts/absence-observations.ts")
        impl.symbol("readAbsences", "worker/accounts/absence-observations.ts")
        impl.symbol("contradictsReceipts", "worker/accounts/absence-observations.ts")
        impl.symbol("recordUsage", "worker/accounts/trial-budget.ts")
    ]
    verified_by = [
        impl.file("worker/accounts/resume-receipts.test.ts", "Verify SQLite authorization, versioned window races, exact decisive compare-and-set, both-missing fencing, retry, failure and seat release.")
        impl.file("worker/accounts/absence-observations.test.ts", "Check atomic observations, stale writes, receipt contradictions, failures and seat release in SQLite.")
    ]
}

impl.Bind(ref.requirement("t21")) {
    verified_by = [impl.file("src/lobby/turnstile-view.test.tsx", "公開βの利用開始前にCookieの失効、戦績の自動削除と事業者の復元期間を区別して表示する。")]
}

impl.Bind(ref.requirement("t22")) {
    verified_by = [
        impl.file("worker/accounts/beta-capacity.test.ts", "新規発行と待機室の上限に達しても、参加・開始・次局・精算・再戦を妨げない。")
        impl.file("worker/trial.test.ts", "通常枠の超過時は復帰用の予備枠を先に確認し、監視の障害時も席を巡回する。")
        impl.file("worker/accounts/beta-release.test.ts", "移行の順序・初期状態、日替わりと手動再開、既存対戦の継続を検査する。")
        impl.file("worker/accounts/usage-guard.test.ts", "監視の停止が新規受付と再戦同意を拒否し、既存卓の復帰・次局・精算・解放を妨げないことを確認する。")
        impl.file("worker/accounts/resume-receipts.test.ts", "Keep admitted receipts and fenced decisions retryable through independent SQLite failures.")
        impl.file("worker/accounts/absence-observations.test.ts", "Surface observation read and write failures and retain committed values.")
        impl.file("worker/abuse.test.ts", "復帰用の頻度制限が故障したときは本人確認に進む。")
    ]
}

impl.Bind(ref.constraint("free_plan")) {
    verified_by = [
        impl.file("worker/accounts/beta-capacity.test.ts", "ゲストと待機室の新設枠を別接続の競合・日替わり・停止・再試行・再戦を含めて検査する。")
        impl.file("worker/accounts/beta-release.test.ts", "βでの手動再開には当日分の正常な照会と対戦・復帰用の予備を必須とする。")
        impl.file("worker/usage.test.ts", "UTC当日の概算の警戒値、欠損・取得障害・遅延時の判定を検査する。")
        impl.file("worker/accounts/trial-budget.test.ts", "警告、取得不能、手動停止や監視の失効後に正常な集計が届いても自動再開しない。")
        impl.file("worker/accounts/resume-receipts.test.ts", "Count logical row changes for receipt, retry, fence and stale operations.")
    ]
    unverified = [impl.Gap { reason = "使用量の照会には標本誤差と遅延があり、DOの保存行数・実行時間・容量や本番停止点の妥当性は確認できない。" }]
}
