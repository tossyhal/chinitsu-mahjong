import ael.impl
import ael.ref

impl.Bind(ref.component("client")) {
    code = [
        impl.symbol("createClient", "src/client.ts"),
        impl.symbol("readSession", "src/client-session.ts"),
        impl.symbol("roomFrom", "src/client-session.ts"),
        impl.symbol("stale", "src/client-session.ts"),
        impl.symbol("invalidEnding", "src/client-session.ts"),
        impl.symbol("post", "src/client-session.ts"),
        impl.symbol("createAccountCommands", "src/client-operations.ts"),
        impl.symbol("rotatedSession", "src/client-operations.ts"),
        impl.symbol("passkeySlots", "src/client-operations.ts"),
        impl.symbol("deletionOutcome", "src/client-operations.ts")
    ]
    verified_by = [
        impl.file("src/client.test.tsx", "模擬HTTPとWebSocketでゲスト、招待、待機から盤面への接続、切断・終了と破棄を確認する。"),
        impl.file("src/client-lifecycle.test.tsx", "リスナーの管理、世代・席の同期フィルタ、切断・再試行処理とアカウント要求のライフサイクルを検査する。")
    ]
}

impl.Bind(ref.requirement("t10")) {
    verified_by = [impl.file("src/client.test.tsx", "URLと6桁コードの招待確認を明示参加から分け、競合後の更新、準備・退出と削除通知を確認する。招待URLからの再開は本人の席を先に照合し、席がなければ招待確認に進み、初回の照合失敗後は自動再照会と明示更新のどちらでも本人の席を優先する。待機室の再読込で部屋主にコードだけを戻し、別卓にURLを持ち越さず、接続交代で招待を消す。")]
    unverified = [impl.Gap { reason = "独立した端末と実卓での参加・削除の競合、対戦完走と再戦は対象外。" }]
}

impl.Bind(ref.requirement("t11")) {
    verified_by = [impl.file("src/client.test.tsx", "初回の本人確認・席照合と局面受信前の一時障害から復帰し、再試行の上限と破棄・別操作での中止を確認する。")]
    unverified = [impl.Gap { reason = "応答も切断通知も届かないままの回線障害や、実機での再読み込みは未検証。" }]
}

impl.Bind(ref.requirement("t10")) {
    verified_by = [impl.file("src/client.test.tsx", "Keep automatic invite startup and concurrent invite lookup generation-guarded.")]
}

impl.Bind(ref.requirement("t11")) {
    verified_by = [impl.file("src/client.test.tsx", "Recheck silent sockets and stalled operations only after an explicit update.")]
}

impl.Bind(ref.requirement("t13")) {
    verified_by = [impl.file("src/client.test.tsx", "名前変更は現セッションで成功したときだけ反映し、別タブでの変更後は本人の席と表示名を合わせる。パスキー未登録のゲストも有効なセッションで招待URLを開くと、待機中・対戦中の本人の席へ復帰する。")]
}

impl.Bind(ref.requirement("t17")) {
    verified_by = [impl.file("src/client.test.tsx", "待機・盤面で確認した世代を同じタブの再読み込みと自動復帰に使い、失効・拒否後は明示更新を待つ。初回の自動再照会後に世代不明なら初回専用の接続に限る。現接続に限る準備と退出、遅着と同一操作の再送も確認する。")]
    unverified = [impl.Gap { reason = "世代の保存直後に通知を失うと交代済みと区別できず、明示更新が必要。実端末間の引き継ぎと卓の世代更新・受付の競合は模擬通信では未検証。" }]
}
