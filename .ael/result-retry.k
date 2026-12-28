import ael.ref
import ael.impl

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob("worker/accounts/results.ts"), impl.glob("worker/accounts/results.sql")]
}

impl.Bind(ref.component("accounts").operation("record_result")) {
    code = [
        impl.symbol("recordResult", "worker/accounts/results.ts")
        impl.file("worker/accounts/results.sql", "対戦IDと内容の照合記録、両者の戦績更新を一括で確定する。")
    ]
    verified_by = [impl.file("worker/accounts/results.test.ts", "T11・T20・T21・T23：SQLiteで応答消失後の再送、内容の衝突、片側欠落、退会後、勝敗順、無効試合を検証する。")]
    unverified = [impl.Gap { reason = "実D1、卓の保存・次戦保留との統合、退会・復元時の照合、T22の独立した再試行経路は未検証。" }]
}
