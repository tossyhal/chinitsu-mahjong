import ael.impl
import ael.ref

impl.Bind(ref.component("accounts")) {
    owns = [
        impl.glob("worker/accounts/passkeys.ts")
        impl.glob("worker/accounts/passkeys.sql")
        impl.glob("worker/accounts/challenges.ts")
        impl.glob("worker/accounts/challenges.sql")
    ]
}

impl.Bind(ref.component("accounts").operation("authorize")) {
    code = [
        impl.symbol("newSession", "worker/accounts/guests.ts")
        impl.symbol("issueChallenge", "worker/accounts/challenges.ts")
        impl.symbol("consumeChallenge", "worker/accounts/challenges.ts")
        impl.file("worker/accounts/challenges.sql", "用途と本人をセッション別に記録し、期限切れの値を回収する。")
        impl.symbol("hasPasskey", "worker/accounts/passkeys.ts")
        impl.symbol("findPasskey", "worker/accounts/passkeys.ts")
        impl.symbol("registerPasskey", "worker/accounts/passkeys.ts")
        impl.symbol("loginWithPasskey", "worker/accounts/passkeys.ts")
        impl.file("worker/accounts/passkeys.sql", "鍵の登録・カウンタ更新、旧権限の失効と新セッション発行を一括で確定する。")
    ]
    verified_by = [
        impl.file("worker/accounts/challenges.test.ts", "用途・世代・セッションの一致、消費の一意性、期限と再発行を検査する。")
        impl.file("worker/accounts/passkeys.test.ts", "登録とログインの競合、予約、世代・カウンタと障害時の取り消しを検査する。")
    ]
}

impl.Bind(ref.component("gateway")) {
    owns = [impl.glob("worker/passkey-gateway.ts")]
    code = [impl.symbol("passkey", "worker/passkey-gateway.ts")]
    verified_by = [
        impl.file("worker/passkey-gateway.test.ts", "固定の開発元・CSRF対策、本文形式と上限を検査する。")
        impl.file("tests/table.test.mjs", "ローカルのWorkerとD1でパスキーの初回登録、未着席の復帰・切替と旧権限の失効を検証する。")
    ]
}

impl.Bind(ref.component("client")) {
    code = [
        impl.symbol("PasskeyConfirmationForm", "src/lobby/Lobby.tsx")
        impl.symbol("passkeysAvailable", "src/passkeys.ts")
        impl.symbol("usePasskey", "src/passkeys.ts")
    ]
    verified_by = [impl.file("src/lobby/Passkey.test.tsx", "パスキーの案内、切替前の選択と確認、本人変更時の破棄を検査する。")]
}

impl.Bind(ref.requirement("t13")) {
    verified_by = [
        impl.file("worker/accounts/passkeys.test.ts", "初回登録と別IDへの切替で双方の戦績を維持し、着席中や失効後は拒否する。")
        impl.file("src/lobby/Passkey.test.tsx", "ゲスト利用、未登録時の警告と切替・取消・登録の選択肢を確認する。")
        impl.file("src/client.test.tsx", "登録成功後は交代後のセッションで再取得し、取消・検証失敗では元のゲストを維持する。")
        impl.file("tests/table.test.mjs", "初回登録、別セッションでの復帰、本人確認・署名・Origin・RP IDの不一致を検査する。")
        impl.file("tests/passkey.mjs", "実通信試験だけで使う一時鍵で登録・認証応答を作る。")
    ]
    unverified = [impl.Gap { reason = "着席先へのパスキー復帰、退会、本番ドメインと実機間の認証は未検証。" }]
}

impl.Bind(ref.requirement("t21")) {
    verified_by = [
        impl.file("worker/accounts/challenges.test.ts", "同時消費・再利用・期限切れと別セッションの値を拒否する。")
        impl.file("worker/accounts/passkeys.test.ts", "旧セッションの失効、同時登録と失敗時の原子性を検査する。")
        impl.file("tests/table.test.mjs", "失敗した認証応答の後でも同じチャレンジの再利用を拒否する。")
        impl.file("src/client.test.tsx", "確定応答消失後に旧画面を破棄し、自動再送しない。")
    ]
}
