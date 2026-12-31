import ael.impl
import ael.ref

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob("worker/accounts/deletion.ts"), impl.glob("worker/accounts/deletion.sql")]
}

impl.Bind(ref.component("accounts").operation("authorize")) {
    code = [
        impl.symbol("issueDeletionChallenge", "worker/accounts/deletion.ts")
        impl.symbol("consumeDeletionChallenge", "worker/accounts/deletion.ts")
        impl.symbol("deleteAccount", "worker/accounts/deletion.ts")
        impl.file("worker/accounts/deletion.sql", "退会専用の再認証と、本人の戦績・認証情報の削除を扱う。")
    ]
    verified_by = [impl.file("worker/accounts/deletion.test.ts", "本人の認証状態・席予約との競合と削除の原子性を検査する。")]
}

impl.Bind(ref.invariant("result_once")) {
    verified_by = [impl.file("worker/accounts/deletion.test.ts", "退会後の結果再送で本人の戦績を復活させず、相手にも二重加算しない。")]
}

impl.Bind(ref.component("client")) {
    code = [impl.symbol("AccountDeletionForm", "src/lobby/AccountDeletionForm.tsx")]
    verified_by = [impl.file("src/lobby/AccountDeletion.test.tsx", "本人の再確認と取消、パスキー非対応時の制限を確認する。")]
}

impl.Bind(ref.requirement("t13")) {
    verified_by = [
        impl.file("tests/table.test.mjs", "未着席のゲストと登録済み本人の退会後に、旧セッション・登録済みだった鍵での復帰を拒否する。")
        impl.file("src/client.test.tsx", "ゲストの削除を一度だけ送信し、成功後は本人の表示を消す。")
    ]
}

impl.Bind(ref.requirement("t21")) {
    verified_by = [
        impl.file("worker/accounts/deletion.test.ts", "退会時に本人の戦績を削除し、結果の再送でも復活させず、相手の戦績を維持する。")
        impl.file("worker/accounts/deletion.test.ts", "合成データの復元候補を停止時点のSQLiteと照合し、退会・失効の巻き戻りや未完の処理を拒否する。")
        impl.file("worker/gateway.test.ts", "ゲストの退会で送信元・現セッションと明示的な再確認を要求する。")
        impl.file("worker/passkey-gateway.test.ts", "登録済みの退会要求は本人のセッションと用途ごとの項目だけを受け付ける。")
        impl.file("tests/table.test.mjs", "登録済みの本人には退会専用の再認証を求め、別人の鍵と再利用を拒否し、対戦相手の戦績を保つ。")
        impl.file("src/client.test.tsx", "退会の再認証を中止でき、削除の確定応答を失っても再送しない。")
        impl.file("src/lobby/AccountDeletion.test.tsx", "本人や画面が変わった後の確認を無効にし、確定の連打を防ぐ。")
    ]
}
