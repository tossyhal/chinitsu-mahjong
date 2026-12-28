import ael.ref
import ael.impl

impl.Bind(ref.component("table")) {
    owns = [impl.glob("worker/table/lobby.ts")]
    code = [
        impl.symbol("createLobby", "worker/table/lobby.ts")
        impl.symbol("stepLobby", "worker/table/lobby.ts")
        impl.symbol("lobbyView", "worker/table/lobby.ts")
    ]
    verified_by = [impl.file("worker/table/lobby.test.ts", "待機卓の席・準備・期限・削除の直列遷移と本人向けDTOを検証する。")]
}

impl.Bind(ref.component("table").operation("render_seat")) {
    code = [impl.symbol("lobbyView", "worker/table/lobby.ts")]
    verified_by = [impl.file("worker/table/lobby.test.ts", "待機中の本人・予約の照合と、許可リストだけで作るDTOを確認する。")]
    unverified = [impl.Gap { reason = "待機画面への実通信・復帰・エラー応答とログは未試験。" }]
}

impl.Bind(ref.requirement("t10")) {
    verified_by = [impl.file("worker/table/lobby.test.ts", "待機期限、同一アカウントの二重着席、席交代、双方の準備と開始・削除の競合を確認する。")]
    unverified = [impl.Gap { reason = "招待URL・コード、独立した2クライアント、実卓への接続・対戦・再戦は未試験。" }]
}

impl.Bind(ref.requirement("t12")) {
    verified_by = [impl.file("worker/table/lobby.test.ts", "予約や版の不一致の拒否、期限到来時の不正入力、待機画面の許可リストを確認する。")]
    unverified = [impl.Gap { reason = "認証済みの接続、実通信・復帰・エラー・ログでの非開示は未試験。" }]
}
