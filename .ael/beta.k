import ael.ref
import ael.impl

impl.Bind(ref.component("client")) {
    code = [
        impl.symbol("verifyGuest", "src/lobby/turnstile.ts")
        impl.file("public/guest-check.html", "ゲストの安全確認中にだけ外部スクリプトを読み込むための専用文書。")
        impl.file("src/lobby/Lobby.tsx", "ゲストの新規発行時だけ安全確認を行い、失敗時は再試行できるようにする。")
        impl.file("src/client.ts", "安全確認の結果はゲスト発行のヘッダーだけに送る。")
    ]
    verified_by = [
        impl.file("src/guest-turnstile.test.tsx", "トークンの送信範囲と再送防止、招待からの再試行、受付停止の表示を検査する。")
        impl.file("src/lobby/turnstile.test.tsx", "合成応答で確認用フレームの取り外し、エラー・中断・再試行を検査する。")
        impl.file("src/lobby/turnstile-view.test.tsx", "初回だけの案内と未設定時の表示を検査する。")
    ]
}

impl.Bind(ref.component("gateway")) {
    owns = [impl.glob("worker/abuse.ts"), impl.glob("worker/usage.ts"), impl.glob(".mise/tasks/usage")]
    code = [
        impl.file(".mise/tasks/usage", "アカウント全体の当日の呼び出し・D1読み書き概算を読み取り専用で照会する。")
        impl.symbol("readUsage", "worker/usage.ts")
        impl.symbol("limitApi", "worker/abuse.ts")
        impl.symbol("verifyGuest", "worker/abuse.ts")
        impl.file("worker/trial.ts", "公開前検証の入口ではAccessの確認後、API・WebSocketの頻度を制限し、新規登録の検証を指定する。")
    ]
    verified_by = [
        impl.file("worker/abuse.test.ts", "接続元の欠落・頻度超過・障害、トークンの形式、Siteverifyの応答・宛先・用途と失敗を検査する。")
    ]
}

impl.Bind(ref.component("gateway").operation("admit")) {
    verified_by = [
        impl.file("worker/trial.test.ts", "検証モードでもAccessを必須とし、頻度制限を通った要求だけをゲームに渡す。")
        impl.file("worker/gateway.test.ts", "新規発行はDB照会前に検証し、既存のセッションにはBot対策用のトークンを要求しない。")
    ]
    unverified = [impl.Gap { reason = "実端末でのTurnstileの操作と共有回線での頻度制限は合成応答の試験では保証しない。" }]
}

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob("worker/accounts/beta-capacity.sql"), impl.glob("worker/accounts/usage-guard.sql")]
    code = [
        impl.file("worker/accounts/beta-capacity.sql", "ゲストと待機室の新設件数を、各作成と同じSQL文でUTC日ごとに計上する。")
        impl.file("worker/accounts/usage-guard.sql", "停止中と監視失効時は新規ゲスト・部屋作成・開始・再戦同意を書き込み時に拒否する。")
        impl.symbol("recordUsage", "worker/accounts/trial-budget.ts")
    ]
}

impl.Bind(ref.requirement("t22")) {
    verified_by = [
        impl.file("worker/accounts/beta-capacity.test.ts", "新規発行と待機室の上限に達しても、参加・開始・次局・精算・再戦を妨げない。")
        impl.file("worker/trial.test.ts", "通常枠の超過時は復帰用の予備枠を先に確認し、監視の障害時も席を巡回する。")
        impl.file("worker/accounts/usage-guard.test.ts", "監視の停止が新規受付と再戦同意を拒否し、既存卓の復帰・次局・精算・解放を妨げないことを確認する。")
        impl.file("worker/abuse.test.ts", "復帰用の頻度制限が故障したときは本人確認に進む。")
    ]
}

impl.Bind(ref.constraint("free_plan")) {
    verified_by = [
        impl.file("worker/accounts/beta-capacity.test.ts", "ゲストと待機室の新設枠を別接続の競合・日替わり・停止・再試行・再戦を含めて検査する。")
        impl.file("worker/usage.test.ts", "UTC当日の概算の警戒値、欠損・取得障害・遅延時の判定を検査する。")
        impl.file("worker/accounts/trial-budget.test.ts", "警告、取得不能、手動停止や監視の失効後に正常な集計が届いても自動再開しない。")
    ]
    unverified = [impl.Gap { reason = "使用量の照会には標本誤差と遅延があり、DOの保存行数・実行時間・容量や本番停止点の妥当性は確認できない。" }]
}
