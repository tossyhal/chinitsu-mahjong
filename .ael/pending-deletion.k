import ael.impl
import ael.ref

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob("worker/accounts/pending-deletion.sql")]
}

impl.Bind(ref.component("accounts").operation("authorize")) {
    code = [
        impl.symbol("deletionKeys", "worker/accounts/deletion.ts")
        impl.symbol("requestDeletion", "worker/accounts/deletion.ts")
        impl.file("worker/accounts/pending-deletion.sql", "受付と同時に認証を失効させ、当該終了通知での席解放と本人削除を一括で確定する。")
    ]
    verified_by = [impl.file("worker/accounts/deletion.test.ts", "予約付きの再認証と申請、遅着したログインや削除を検査する。")]
}

impl.Bind(ref.invariant("result_once")) {
    verified_by = [impl.file("worker/accounts/deletion.test.ts", "片方または双方の削除申請後、戦績反映と席解放の障害から二重加算せずに復旧する。")]
}

impl.Bind(ref.component("client")) {
    code = [impl.symbol("resultDeletionTransition", "src/result/Result.tsx")]
    verified_by = [impl.file("src/result/Result.test.tsx", "戦績の反映待ちに限って退会の申請と取消を受け付ける。")]
}

impl.Bind(ref.component("gateway")) {
    code = [impl.symbol("pendingDeletion", "worker/passkey-gateway.ts")]
    verified_by = [impl.file("worker/passkey-gateway.test.ts", "反映待ちの退会申請を本人と卓に限定し、送信元・形式を検査する。")]
}

impl.Bind(ref.component("table")) {
    code = [impl.file("worker/table/room.ts", "対戦終了と当該予約を確認し、退会申請とログイン・戦績反映を直列に処理する。")]
    verified_by = [impl.file("tests/table.test.mjs", "対戦中は退会を拒否し、申請を受け付けた席の接続を失効する。")]
}

impl.Bind(ref.requirement("t13")) {
    verified_by = [impl.file("tests/table.test.mjs", "反映待ちの申請後は旧セッションと既存の鍵で復帰できない。")]
}

impl.Bind(ref.requirement("t20")) {
    verified_by = [impl.file("tests/table.test.mjs", "戦績反映前・席解放前に停止しても申請を受け付け、照合後に相手の戦績を維持する。")]
}

impl.Bind(ref.requirement("t21")) {
    verified_by = [
        impl.file("worker/passkey-gateway.test.ts", "申請対象の指定、ゲストの再確認とパスキー再認証の入力を区別する。")
        impl.file("src/result/Result.test.tsx", "本人・対戦結果の変更や取消後の古い確認を拒否し、申請の連打を防ぐ。")
        impl.file("src/client.test.tsx", "退会受付の応答と失効通知が前後しても再送せず、戦績反映が先なら再認証を中止する。")
        impl.file("tests/table.test.mjs", "ゲストと登録済み本人の申請、再認証・失効、集計後の削除と相手の戦績を実通信で確認する。")
    ]
}

impl.Bind(ref.requirement("t22")) {
    verified_by = [impl.file("tests/table.test.mjs", "退会申請後も予約を残し、再接続なしに独立巡回で戦績を反映する。")]
}
