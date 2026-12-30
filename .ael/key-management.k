import ael.impl
import ael.ref

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob("worker/accounts/key-management.ts"), impl.glob("worker/accounts/key-management.sql")]
}

impl.Bind(ref.component("accounts").operation("authorize")) {
    code = [
        impl.symbol("listKeys", "worker/accounts/key-management.ts")
        impl.symbol("issueKeyChallenge", "worker/accounts/key-management.ts")
        impl.symbol("consumeKeyChallenge", "worker/accounts/key-management.ts")
        impl.symbol("reauthenticateKey", "worker/accounts/key-management.ts")
        impl.symbol("consumeAddition", "worker/accounts/key-management.ts")
        impl.symbol("addKey", "worker/accounts/key-management.ts")
        impl.file("worker/accounts/key-management.sql", "本人の再認証と鍵の追加・削除に伴うセッションの交代を記録する。")
    ]
    verified_by = [impl.file("worker/accounts/key-management.test.ts", "再認証の用途・期限・世代、席予約との競合、鍵の増減と最後の1本の保持を検証する。")]
}

impl.Bind(ref.component("client")) {
    code = [impl.symbol("PasskeyManagementPanel", "src/lobby/AccountPanels.tsx")]
    verified_by = [impl.file("src/lobby/PasskeyManagement.test.tsx", "登録番号の一覧、確認・取消と古い画面の操作拒否を検査する。")]
}

impl.Bind(ref.requirement("t13")) {
    verified_by = [
        impl.file("tests/table.test.mjs", "最初の鍵と予備鍵を別々に登録し、削除した鍵でのログインを拒否して残った鍵で本人に戻る。")
        impl.file("src/client.test.tsx", "再認証直後に追加を中止しても、交代後の本人を維持する。")
        impl.file("src/lobby/PasskeyManagement.test.tsx", "初回登録時の予備鍵の案内と未着席の本人への管理画面を確認する。")
    ]
}

impl.Bind(ref.requirement("t21")) {
    verified_by = [
        impl.file("worker/accounts/key-management.test.ts", "並行した削除でも最後の1本が残り、旧セッションでは鍵を変更できない。")
        impl.file("worker/passkey-gateway.test.ts", "管理操作ごとに本人のセッションと対象番号、要求形式を制限する。")
        impl.file("tests/table.test.mjs", "別人の鍵や目的外の応答の拒否、再認証、追加と削除の成功時の旧権限失効を実通信で検査する。")
        impl.file("src/client.test.tsx", "再認証後のセッションだけで登録を続け、応答が失われても変更を再送しない。")
        impl.file("src/lobby/PasskeyManagement.test.tsx", "本人・番号一覧・接続が変わった後の操作を拒否し、最後の1本は削除できない。")
    ]
    unverified = [impl.Gap { reason = "物理認証器や同期先ごとの挙動、退会後のバックアップ復元時の再照合は未検証。" }]
}
