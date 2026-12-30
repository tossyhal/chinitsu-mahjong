import ael.impl
import ael.ref

impl.Bind(ref.component("client")) {
    code = [
        impl.symbol("createBoardChannel", "src/board/channel.ts"),
        impl.symbol("snapshot", "src/board/snapshot.ts"),
        impl.symbol("permissions", "src/board/permissions.ts"),
        impl.symbol("discardAllowed", "src/board/permissions.ts"),
        impl.symbol("sharedActionResolved", "src/board/permissions.ts")
    ]
    verified_by = [impl.file("src/board/channel.test.tsx", "模擬ソケットで確定、再同期、再送、失効と不正形式を検証する。")]
}

impl.Bind(ref.component("client")) {
    verified_by = [impl.file("src/client.test.tsx", "Exercise stalled operations and explicit resynchronization with synthetic sockets.")]
}

impl.Bind(ref.invariant("no_hints")) {
    verified_by = [impl.file("src/board/channel.test.tsx", "3種の槓を含め、異なる本人の牌で確定前に通信せず、確定と復帰時の送信内容・回数を比較する。")]
}

impl.Bind(ref.requirement("t12")) {
    verified_by = [impl.file("src/board/channel.test.tsx", "本人向け局面と確定入力を用いた再同期・再送と、ログ出力がないことを模擬ソケットで確認する。")]
    unverified = [impl.Gap { reason = "実通信・認証・サーバーの席別出力とログを通した非開示は未検証。" }]
}

impl.Bind(ref.requirement("t14")) {
    verified_by = [impl.file("src/board/channel.test.tsx", "同一受付の重複確定と復帰後の旧入力の再利用を抑止する。")]
    unverified = [impl.Gap { reason = "実端末の画面・入力操作と接続機構の統合は未検証。" }]
}

impl.Bind(ref.requirement("t17")) {
    verified_by = [impl.file("src/board/channel.test.tsx", "新旧接続の遅着・世代・失効・再送時の対戦、局、受付の照合を確認する。")]
    unverified = [impl.Gap { reason = "卓の認証済み世代更新、端末引き継ぎと実通信の競合は未検証。" }]
}

impl.Bind(ref.requirement("t14")) {
    verified_by = [impl.file("src/client.test.tsx", "Expose the existing update control for a stalled action and hide the board while resynchronizing.")]
}

impl.Bind(ref.requirement("t17")) {
    verified_by = [impl.file("src/client.test.tsx", "Check manual recovery, stale messages, generation and acknowledged receipts without replay.")]
}
