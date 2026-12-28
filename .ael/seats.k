import ael.ref
import ael.impl

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob("worker/accounts/seats.ts"), impl.glob("worker/accounts/seats.sql"), impl.glob("worker/accounts/room-mode.sql")]
}

impl.Bind(ref.component("accounts").operation("authorize")) {
    code = [
        impl.symbol("createRoom", "worker/accounts/seats.ts")
        impl.file("worker/accounts/room-mode.sql", "作成時に選んだ対局形式を両席の予約に保存し、旧予約はデスマッチとする。")
        impl.symbol("previewRoom", "worker/accounts/seats.ts")
        impl.symbol("reserveSeat", "worker/accounts/seats.ts")
        impl.symbol("currentSeat", "worker/accounts/seats.ts")
        impl.symbol("confirmSeat", "worker/accounts/seats.ts")
        impl.symbol("releaseSeat", "worker/accounts/seats.ts")
        impl.file("worker/accounts/seats.sql", "本人と卓内の席をそれぞれ一意に制限し、招待を部屋主の席に結び付ける。")
    ]
    verified_by = [impl.file("worker/accounts/seats.test.ts", "T10・T13・T22：SQLiteで招待と予約、セッション失効、再起動・応答消失時の照合を検証する。")]
    unverified = [impl.Gap { reason = "本番D1、卓での開始・削除・待機期限の判定、接続世代の交代、独立した障害照合はこの試験の対象外。" }]
}

impl.Bind(ref.requirement("t10")) {
    verified_by = [impl.file("worker/accounts/seats.test.ts", "対局形式を旧予約と新規の両席で照合し、プレビューで着席せず、空席の競合・二重着席・期限切れ・コード再割当後の旧招待を拒否する。")]
    unverified = [impl.Gap { reason = "2クライアントの準備・対戦・再戦、開始と削除の競合、待機卓の清掃はこの試験の対象外。" }]
}
impl.Bind(ref.requirement("t13")) {
    verified_by = [impl.file("worker/accounts/seats.test.ts", "認証後の期限切れ・世代交代・本人の不一致・名前変更では予約できず、未確定を含む予約後は名前を変更できない。")]
    unverified = [impl.Gap { reason = "パスキー、本人の切替・削除、戦績の閲覧権限はこの試験の対象外。" }]
}
impl.Bind(ref.requirement("t22")) {
    verified_by = [impl.file("worker/accounts/seats.test.ts", "保存失敗と応答消失を区別し、旧予約の再送が別の席を解放しないことを検証する。")]
}
