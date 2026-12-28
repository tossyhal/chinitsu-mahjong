import ael.ref
import ael.impl

impl.Bind(ref.component("table")) {
    owns = [impl.glob("worker/table/round-actions.ts")]
}

impl.Bind(ref.component("table").operation("accept")) {
    code = [
        impl.symbol("roundDecision", "worker/table/round-actions.ts")
        impl.symbol("toReplayAction", "worker/table/round-actions.ts")
    ]
    verified_by = [impl.file("worker/table/round-actions.test.ts", "T01の異常停止、T02〜T04・T12・T18の公開条件による受付と受理済み操作の変換。")]
    unverified = [impl.Gap { reason = "実卓・実Wasmとの統合、保存・通信を含む判断前の対照は未試験。槓は受付対象外。" }]
}

impl.Bind(ref.component("table").operation("expire")) {
    code = [impl.symbol("timeoutAction", "worker/table/round-actions.ts")]
    verified_by = [impl.file("worker/table/round-actions.test.ts", "見送り・ツモ切り・鳴き後の公開制限を守る自動打牌と候補外の拒否。")]
    unverified = [impl.Gap { reason = "抽選の一様性・結果の保存と復元、実卓・アラームとの統合は未試験。" }]
}
