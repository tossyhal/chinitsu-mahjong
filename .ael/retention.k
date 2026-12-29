import ael.impl
import ael.ref

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob("worker/accounts/retention.ts"), impl.glob("worker/accounts/retention.sql")]
    code = [
        impl.symbol("purgeExpired", "worker/accounts/retention.ts")
        impl.file("worker/accounts/retention.sql", "終了時刻と認証用の有効期限に索引を追加する。")
    ]
    verified_by = [
        impl.file("worker/accounts/finished.test.ts", "終了通知の閲覧期限と回収時刻を揃え、予約中の人を除外して件数を制限する。")
        impl.file("worker/accounts/deletion.test.ts", "期限切れの認証準備行を回収し、本人のセッションと席を残す。")
    ]
}

impl.Bind(ref.flow("recovery")) {
    code = [impl.file("worker/index.ts", "予約の巡回と期限切れ行の回収を独立に実行する。")]
    verified_by = [impl.file("tests/table.test.mjs", "ローカルの定期照合で有効・無効の期限切れ通知を削除し、両者の戦績を残す。")]
}

impl.Bind(ref.constraint("free_plan")) {
    verified_by = [impl.file("worker/accounts/deletion.test.ts", "同じ500人が毎日遊ぶ場合と毎日全員が新規の場合で、30日分の照合記録とID・戦績のSQLite使用量を測る。無料枠の上限への適合は判定しない。")]
    unverified = [impl.Gap { reason = "実利用時のID増加率とD1使用量、最終利用からの未登録ゲストの削除期限、再送を打ち切れる条件は未確定。" }]
}
impl.Bind(ref.requirement("t13")) {
    verified_by = [impl.file("worker/accounts/deletion.test.ts", "セッション期限と別IDへの切替による失効を本人データの削除と区別する。")]
}
impl.Bind(ref.requirement("t20")) {
    verified_by = [
        impl.file("worker/accounts/finished.test.ts", "通知回収後の再送でも次の予約を解放せず、戦績と照合記録を維持する。")
        impl.file("worker/accounts/deletion.test.ts", "90日後に清掃して再送しても戦績を二重に反映しない。")
    ]
}
impl.Bind(ref.requirement("t21")) {
    verified_by = [impl.file("worker/accounts/deletion.test.ts", "期限切れの交代準備を削除した後も遅着した確定を拒否し、交代を取り消せる。退会後の遅延再送は本人を復活させず、相手の戦績を保つ。")]
}
impl.Bind(ref.requirement("t22")) {
    verified_by = [impl.file("worker/index.test.ts", "回収と予約照合のどちらが失敗しても他方は実行し、次回に再試行する。")]
}
