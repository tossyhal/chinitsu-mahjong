import ael.ref
import ael.impl

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob("worker/accounts/admission.ts"), impl.glob("worker/accounts/admission.sql")]
    code = [impl.symbol("hasCapacity", "worker/accounts/admission.ts")]
}

impl.Bind(ref.component("accounts").operation("authorize")) {
    code = [
        impl.symbol("admit", "worker/accounts/admission.ts")
        impl.file("worker/accounts/admission.sql", "本人と種別ごとに最新の分と受付回数だけを残し、本人削除時に消す。")
    ]
    verified_by = [impl.file("worker/accounts/admission.test.ts", "SQLiteで部屋作成・招待確認と参加・接続の独立枠、別接続の競合、照合失敗、分境界と超過・旧窓での更新抑止を検証する。")]
    unverified = [impl.Gap { reason = "本番D1の計上行数、Gatewayでの照合順、頻度上限の実運用での妥当性はこの試験の対象外。" }]
}

impl.Bind(ref.constraint("free_plan")) {
    verified_by = [impl.file("worker/accounts/admission.test.ts", "日次対戦数・同時卓数と資源別の模擬残量から新規受付の可否を判定し、500 DAUの計画値と局ごとの保存行数の試算を比較する。")]
    unverified = [impl.Gap { reason = "実際の残量の取得、停止基準、予約の共有と運用時の再判定は未検証。" }]
}

impl.Bind(ref.requirement("t22")) {
    verified_by = [impl.file("worker/accounts/admission.test.ts", "模擬残量で作成・開始・再戦を止め、進行卓の復帰を優先する。")]
    unverified = [impl.Gap { reason = "既存卓の保存障害・戦績回収・続行不能卓の無効化・席解放はこの試験の対象外。" }]
}
