import ael.impl
import ael.ref

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob("worker/accounts/statistics.ts"), impl.glob("worker/accounts/statistics.sql")]
}

impl.Bind(ref.component("accounts").operation("record_result")) {
    code = [impl.file("worker/accounts/statistics.sql", "初回の戦績登録と両者の形式別集計を一括で行う。")]
    verified_by = [impl.file("worker/accounts/finished.test.ts", "勝敗・収支・飛び・連勝の形式別集計、片側失敗時の取消、移行以前の再送を検証する。")]
}

impl.Bind(ref.component("accounts").operation("authorize")) {
    code = [impl.symbol("playerStatistics", "worker/accounts/statistics.ts")]
    verified_by = [impl.file("worker/accounts/finished.test.ts", "セッションと本人、期限、世代を集計の取得時にも照合する。")]
}

impl.Bind(ref.component("gateway")) {
    code = [impl.symbol("statistics", "worker/gateway.ts")]
    verified_by = [
        impl.file("tests/table.test.mjs", "本人の戦績に限り、現セッションで集計を返す。")
        impl.file("worker/gateway.test.ts", "戦績照会前の送信元・本人確認と障害時の応答を確認する。")
    ]
}

impl.Bind(ref.component("client")) {
    code = [
        impl.symbol("Statistics", "src/lobby/StatisticsPanel.tsx")
        impl.symbol("isStatistics", "src/lobby/statistics.ts")
        impl.symbol("summarize", "src/lobby/statistics.ts")
    ]
    verified_by = [impl.file("src/lobby/Lobby.test.tsx", "未対戦・未記録と零収支を区別し、勝率と平均得点収支を表示する。")]
}

impl.Bind(ref.requirement("t13")) {
    verified_by = [
        impl.file("src/client.test.tsx", "本人の要求時に限り取得し、別ゲストへの切替後や画面を閉じた後に旧応答を表示しない。")
        impl.file("tests/table.test.mjs", "未認証・他のセッション・ID指定を拒否し、新しいゲストと終了後の本人にだけ戦績を返す。")
        impl.file("worker/accounts/finished.test.ts", "集計の読取前に失効したセッションを拒否する。")
    ]
}

impl.Bind(ref.invariant("result_once")) {
    verified_by = [impl.file("worker/accounts/finished.test.ts", "過去の再送・形式の差替え・片側の削除・無効試合で形式別の集計を重ねない。")]
}
