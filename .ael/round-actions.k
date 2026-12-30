import ael.ref
import ael.impl

impl.Bind(ref.component("table")) {
    owns = [impl.glob("worker/table/round-actions.ts"), impl.glob("worker/table/tile-ids.ts")]
    code = [impl.symbol("validTileIds", "worker/table/tile-ids.ts")]
    verified_by = [impl.file("worker/table/tile-ids.test.ts", "Checks shared opaque tile ID validation and caller errors.")]
}

impl.Bind(ref.component("table").operation("accept")) {
    code = [
        impl.symbol("roundDecision", "worker/table/round-actions.ts")
        impl.symbol("toReplayAction", "worker/table/round-actions.ts")
    ]
    verified_by = [impl.file("worker/table/round-actions.test.ts", "T01の異常停止、T02〜T04・T12・T18の公開条件による受付と受理済み操作の変換。")]
    unverified = [impl.Gap { reason = "実卓での永続化・通信を含む宣言前の全局面対照は未試験。" }]
}

impl.Bind(ref.component("table").operation("expire")) {
    code = [impl.symbol("timeoutAction", "worker/table/round-actions.ts")]
    verified_by = [impl.file("worker/table/round-actions.test.ts", "見送り・ツモ切り・鳴き後の公開制限を守る自動打牌と候補外の拒否。")]
    unverified = [impl.Gap { reason = "実卓での抽選結果の永続化と復元、物理アラームとの統合は未試験。" }]
}
