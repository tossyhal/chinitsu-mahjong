import ael.ref
import ael.impl

impl.Bind(ref.component("table")) {
    owns = [impl.glob("worker/table/random.ts")]
    code = [
        impl.symbol("createHandRandomness", "worker/table/random.ts")
        impl.symbol("chooseRandom", "worker/table/random.ts")
    ]
    verified_by = [impl.file("worker/table/random.test.ts", "洗牌と実牌IDの対応、一様抽選の境界、乱数衝突。")]
}

impl.Bind(ref.requirement("t01")) {
    verified_by = [impl.file("worker/table/random.test.ts", "配牌前の36枚が実牌IDの置換であることを確認する。")]
}

impl.Bind(ref.requirement("t12")) {
    verified_by = [impl.file("worker/table/random.test.ts", "公開用IDの固定長・局内一意性と山順に依存しない添字を確認する。")]
    unverified = [impl.Gap { reason = "卓との接続と席別通信・復帰・エラー・ログでの非開示は未試験。" }]
}

impl.Bind(ref.requirement("t18")) {
    verified_by = [impl.file("worker/table/random.test.ts", "与えられた重複のない候補からの抽選境界を確認する。")]
    unverified = [impl.Gap { reason = "合法候補の算出、時間切れ処理、抽選結果の保存と再実行は未試験。" }]
}
