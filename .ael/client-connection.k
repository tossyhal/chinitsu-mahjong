import ael.impl
import ael.ref

impl.Bind(ref.component("client")) {
    code = [impl.symbol("createClient", "src/client.ts")]
    verified_by = [impl.file("src/client.test.tsx", "模擬HTTPとWebSocketでゲスト、招待、待機から盤面への接続、切断・終了と破棄を確認する。")]
}

impl.Bind(ref.requirement("t10")) {
    verified_by = [impl.file("src/client.test.tsx", "URLと6桁コードの招待確認を明示参加から分け、競合後の更新、準備・退出と削除通知を確認する。招待URLからの再開は本人の席を先に照合し、席がなければ招待確認に進み、照合失敗時は明示更新で再確認する。待機室の再読込で部屋主にコードだけを戻し、別卓にURLを持ち越さず、接続交代で招待を消す。")]
    unverified = [impl.Gap { reason = "独立した端末と実卓での参加・削除の競合、対戦完走と再戦は対象外。" }]
}

impl.Bind(ref.requirement("t13")) {
    verified_by = [impl.file("src/client.test.tsx", "名前変更は現セッションで成功したときだけ反映し、別タブでの変更後は本人の席と表示名を合わせる。パスキー未登録のゲストも有効なセッションで招待URLを開くと、待機中・対戦中の本人の席へ復帰する。")]
}

impl.Bind(ref.requirement("t17")) {
    verified_by = [impl.file("src/client.test.tsx", "待機・盤面で確認した世代を自動復帰に使い、失効・拒否後は明示更新を待つ。現接続に限る準備と退出、遅着と同一操作の再送も確認する。")]
    unverified = [impl.Gap { reason = "実端末間の引き継ぎと卓の世代更新・受付の競合は模擬通信では未検証。" }]
}
