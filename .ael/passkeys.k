import ael.impl
import ael.ref

impl.Bind(ref.component("accounts")) {
    owns = [
        impl.glob("worker/accounts/passkeys.ts")
        impl.glob("worker/accounts/passkeys.sql")
        impl.glob("worker/accounts/seat-login.sql")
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
        impl.symbol("prepareSeatLogin", "worker/accounts/passkeys.ts")
        impl.symbol("commitSeatLogin", "worker/accounts/passkeys.ts")
        impl.symbol("reconcileSeatLogin", "worker/accounts/passkeys.ts")
        impl.symbol("activeSeatSession", "worker/accounts/passkeys.ts")
        impl.file("worker/accounts/seat-login.sql", "認証済みの交代を予約ごとに一時保存する。")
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
        impl.file("tests/table.test.mjs", "ローカルのWorkerとD1でパスキーの初回登録、復帰・切替と旧権限の失効を検証する。")
    ]
}

impl.Bind(ref.component("client")) {
    code = [
        impl.symbol("PasskeyConfirmationForm", "src/lobby/AccountPanels.tsx")
        impl.symbol("passkeysAvailable", "src/passkeys.ts")
        impl.symbol("usePasskey", "src/passkeys.ts")
    ]
    verified_by = [impl.file("src/lobby/Passkey.test.tsx", "パスキーの案内、切替前の選択と確認、本人変更時の破棄を検査する。")]
}

impl.Bind(ref.requirement("t13")) {
    verified_by = [
        impl.file("worker/accounts/passkeys.test.ts", "初回登録と別IDへの切替で双方の戦績を維持し、切替元の着席や失効後は拒否する。")
        impl.file("src/lobby/Passkey.test.tsx", "ゲスト利用、未登録時の警告と切替・取消・登録の選択肢を確認する。")
        impl.file("src/client.test.tsx", "登録成功後は交代後のセッションで再取得し、取消・検証失敗では元のゲストを維持する。")
        impl.file("tests/table.test.mjs", "初回登録、未着席・待機・対戦中の別セッションでの復帰、本人確認・署名・Origin・RP IDの不一致を検査する。待機中の部屋主にだけ元のコードを再提示し、そのコードで参加できることを確認する。")
        impl.file("tests/passkey.mjs", "実通信試験だけで使う一時鍵で登録・認証応答を作る。")
    ]
    unverified = [impl.Gap { reason = "本番ドメインと実機間の認証は未検証。" }]
}

impl.Bind(ref.component("table").operation("presence_changed")) {
    code = [
        impl.file("worker/table/room.ts", "セッション交代を卓で直列化し、旧権限を失効してから本人の再接続を受け付ける。")
        impl.symbol("isCurrent", "worker/table/transport.ts")
    ]
    verified_by = [impl.file("tests/table.test.mjs", "待機・対戦中のパスキー復帰で旧接続を閉じ、元の受付と期限を引き継ぐ。")]
}

impl.Bind(ref.requirement("t17")) {
    verified_by = [
        impl.file("worker/table/transport.test.ts", "接続世代が同じでも交代前のセッション世代を拒否する。")
        impl.file("src/client.test.tsx", "招待経由でも本人の席があればパスキー認証後に元の卓へ接続する。")
        impl.file("src/board/surrender-channel.test.tsx", "権限の照合中に拒否された降参を再送せず、照合後に同じ受付で入力できる。")
        impl.file("tests/table.test.mjs", "本人の再認証後は旧端末の操作を拒否し、局面と判断期限を維持する。")
    ]
}

impl.Bind(ref.requirement("t22")) {
    verified_by = [
        impl.file("worker/table/hand.wasm.test.mts", "交代の再照合で保留中に期限を過ぎた場合の障害無効と確定結果の維持を検査する。")
        impl.file("tests/table.test.mjs", "交代の確定と再照合を妨げ、巡回による復旧で元の局面と期限が再送されることを確認する。")
    ]
}

impl.Bind(ref.requirement("t21")) {
    verified_by = [
        impl.file("worker/accounts/challenges.test.ts", "同時消費・再利用・期限切れと別セッションの値を拒否する。")
        impl.file("worker/accounts/passkeys.test.ts", "旧セッションの失効、同時登録と失敗時の原子性を検査する。")
        impl.file("tests/table.test.mjs", "認証に失敗したチャレンジは再利用できず、セッション交代の保存失敗時には旧端末の操作権を維持する。")
        impl.file("src/client.test.tsx", "確定応答消失後に旧画面を破棄し、自動再送しない。")
    ]
}
