import ael

ael.Requirement("t01") {
    title = "配牌と保存則"
    statement = "配牌から局の終了まで、各実牌は山・手牌・面子・河のいずれか一か所にだけ存在する。"
}
ael.Requirement("t02") {
    title = "同じ公開局面の対照"
    statement = "同じ公開条件ではツモ宣言を確定するまで和了形と未完成形の操作に差がない。"
}
ael.Requirement("t03") {
    title = "ロンと見逃し"
    statement = "打牌に対するロンの正誤は宣言確定後にだけ示し、見逃しやフリテン状態の変化は通知しない。"
}
ael.Requirement("t04") {
    title = "リーチ宣言牌"
    statement = "宣言牌へのロンは正誤ともリーチ判定に優先し、他の応答では宣言者を先に判定する。"
}
ael.Requirement("t05") {
    title = "手牌の手動指定"
    statement = "本人が鳴きに使う実牌を選び、誤った組み合わせも同じ手順で確定できる。"
}
ael.Requirement("t06") {
    title = "得点・供託"
    statement = "同じ親子区分・合計翻数ならツモとロンの支払額は等しく、本場と供託は一度だけ加算する。"
}
ael.Requirement("t07") {
    title = "罰金・飛び"
    statement = "チョンボは当局供託を返して役満払いとし、精算後の0点は続行、負点は敗北とする。"
}
ael.Requirement("t08") {
    title = "終盤"
    statement = "最終打牌はロンのみ受け付け、流局申告を両者の回答確定まで伏せ、各モードの終了条件を適用する。"
}
ael.Requirement("t09") {
    title = "時計"
    statement = "各判断の基本時間と各自の局内考慮時間を区別し、未確定操作は期限到達で破棄する。"
}
ael.Requirement("t10") {
    title = "招待から再戦まで"
    statement = "招待は空席への参加用に限り、異なる二つのアカウントの準備が揃ったときだけ開始する。再戦は有効試合の戦績反映完了から60秒未満の双方同意で、招待なし・同じモードの別対戦として起家を再抽選する。"
}
ael.Requirement("t11") {
    title = "切断と障害"
    statement = "片側切断は60秒未満で復帰でき、再接続だけで判断期限や確定済みの点数は変わらない。"
}
ael.Requirement("t12") {
    title = "非公開情報と不正要求"
    statement = "初回・差分・復帰・エラー経路で非公開情報を守り、無権限の通信や再送を誤宣言として罰しない。"
}
ael.Requirement("t13") {
    title = "アカウント"
    statement = "ゲストのまま遊べ、任意のパスキー登録では本人のIDと基本戦績を維持する。"
}
ael.Requirement("t14") {
    title = "端末と操作"
    statement = "PCとスマートフォンで6宣言を常設し、確認中の取消や局面更新直後の連打で誤確定させない。縦のスマートフォンでは山を中央、宣言を下に置き、横とPCでは右側にまとめる。オンライン専用PWAは招待を含まない起動先を指定し、縦横両方に対応する。"
}
ael.Requirement("t15") {
    title = "オーラスの再局"
    statement = "飛びのないチョンボは親の聴牌止めより優先して同じ親・本場で新しい局IDを発行する。"
}
ael.Requirement("t16") {
    title = "遅延・期限境界"
    statement = "卓の受信時刻で裁定し、遅れて提示した次の判断を遡って時間切れにしない。"
}
ael.Requirement("t17") {
    title = "接続世代・受付"
    statement = "引き継ぎ済みの席に旧端末から届く操作・切断通知・自動復帰は効力を持たない。"
}
ael.Requirement("t18") {
    title = "食い替え・フリテン"
    statement = "食い替え禁止と誤鳴きを区別し、リーチ前の一時フリテンは自身の次の打牌確定で解除する。"
}
ael.Requirement("t19") {
    title = "役と槓の境界"
    statement = "高点法と役満倍率を適用する。搶槓は採用せず、加槓へのロンは常に誤ロンとする。未成立の槓では一発を消さず嶺上牌を取得しない。"
}
ael.Requirement("t20") {
    title = "順序・保存"
    statement = "卓の終了結果を保存してから一度だけ戦績に反映し、順序が決まるまで次戦を保留する。"
}
ael.Requirement("t21") {
    title = "認証・削除"
    statement = "失効した権限を拒否し、最後の鍵の並行削除と退会後の個人データ復活を防ぐ。公開βでは未登録ゲストの最終利用から満30日経過後に、着席・戦績反映・退会処理を妨げず本人分だけを自動削除する。"
}
ael.Requirement("t22") {
    title = "枠不足・サービス障害"
    statement = "無料枠の不足時は進行中の卓を優先し、サービス側の障害をプレイヤーの敗北にしない。"
}
ael.Requirement("t23") {
    title = "双方切断"
    statement = "双方の切断が連続10秒に達した対戦は無効として戦績から除き、接続中の無操作と区別する。"
}
