import ael.ref
import ael.impl

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob("worker/accounts/rematch.sql"), impl.glob("worker/accounts/rematch.ts")]
    code = [
        impl.file("worker/accounts/rematch.sql", "有効試合の戦績反映・席解放の確定時に終了通知とは別の再戦受付を作り、同意状態と破棄条件を管理する。")
        impl.symbol("rematchPair", "worker/accounts/rematch.ts")
        impl.symbol("rematchState", "worker/accounts/rematch.ts")
        impl.symbol("respondToRematch", "worker/accounts/rematch.ts")
    ]
}

impl.Bind(ref.component("gateway").operation("admit")) {
    code = [impl.file("worker/room-gateway.ts", "再戦同意・辞退・照会で本人と対象卓を照合し、成立済みの再戦だけを新しい卓へ送る。")]
    verified_by = [impl.file("worker/room-gateway.test.ts", "再戦の本人認証と入力形式、受付時刻、成立後の予約と卓の照合、招待情報の非開示を検査する。")]
}

impl.Bind(ref.flow("recovery")) {
    code = [impl.file("worker/table/room.ts", "計上済みの再戦2席と現在名から準備済みの卓を復元し、初局の開始処理で起家を再抽選する。")]
    verified_by = [impl.file("tests/table.test.mjs", "卓に未到着の再戦と卓保存後に同期応答を失った再戦を、ローカルの独立巡回から復旧する。")]
}

impl.Bind(ref.requirement("t10")) {
    verified_by = [
        impl.file("worker/accounts/rematch.test.ts", "戦績反映完了から60秒未満の双方同意で同形式の2席を確保し、60秒到達・別卓着席・辞退・無効試合では開始しないことをSQLiteで確認する。計上済みの再戦だけを予約IDで照合し、現在の名前を復元する。")
        impl.file("worker/room-gateway.test.ts", "結果の閲覧期限を過ぎてから戦績を反映した場合も有効な再戦受付を返す。")
        impl.file("tests/table.test.mjs", "2クライアント実通信で3モードの再戦を招待・準備のやり直しなしで開始し、初局・初期点・時計と再戦の辞退を確認する。")
    ]
    unverified = [impl.Gap { reason = "結果画面からの再戦操作と、再戦ごとの起家の抽選自体はこの試験の対象外。" }]
}

impl.Bind(ref.requirement("t17")) {
    verified_by = [
        impl.file("worker/accounts/rematch.test.ts", "旧セッションの同意を引き継がず、別の対戦向けの同意・辞退を拒否する。")
        impl.file("tests/table.test.mjs", "再戦への旧対戦の降参を拒否し、パスキーでの交代後は旧端末の同意・辞退を拒否する。")
    ]
}

impl.Bind(ref.requirement("t20")) {
    verified_by = [
        impl.file("worker/accounts/rematch.test.ts", "反映の遅れと終了通知の回収を再戦の期限と区別し、再送で受付を延長・復活させない。")
        impl.file("worker/accounts/finished.test.ts", "終了通知に結果に対応する卓IDを含め、別卓への照会には返さない。")
    ]
}

impl.Bind(ref.requirement("t21")) {
    verified_by = [impl.file("worker/accounts/deletion.test.ts", "退会時に再戦受付も破棄し、戦績の遅延再送で復活させない。")]
}

impl.Bind(ref.requirement("t22")) {
    verified_by = [
        impl.file("worker/accounts/rematch.test.ts", "再戦の2席目や計上に失敗した場合に全体を戻し、再送で1回だけ成立させる。期限切れの再戦受付を巡回で回収する。")
        impl.file("tests/table.test.mjs", "模擬予算の枠不足時に再戦の受付を止め、計上済みの再戦は卓保存前後の障害から枠を取り直さずに復旧する。")
    ]
    unverified = [impl.Gap { reason = "再戦の同意応答を失った端末の自動再照会と、巡回復旧後に片方または双方が初回未接続のままの裁定はこの試験の対象外。" }]
}
