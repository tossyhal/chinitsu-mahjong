import ael.impl
import ael.ref

impl.Bind(ref.component("client")) {
    code = [
        impl.symbol("Lobby", "src/lobby/Lobby.tsx")
        impl.symbol("RenameForm", "src/lobby/Lobby.tsx")
        impl.file("src/lobby/protocol.ts", "ロビーの表示状態と親に渡すコマンドの形式。")
        impl.file("src/lobby/interaction.ts", "未確定の確認、古い表示の拒否と重複操作の抑止。")
        impl.file("src/lobby/lobby.css", "検証用の仮ロビーの配置。")
    ]
    verified_by = [impl.file("src/lobby/Lobby.test.tsx", "状態遷移、確認と取消、表示内容、処理中と失敗後の操作を検査する。")]
}

impl.Bind(ref.requirement("t13")) {
    verified_by = [impl.file("src/lobby/Lobby.test.tsx", "設定からの名前変更、取消、入力検査、再試行、本人変更時の下書き破棄を確認する。")]
}

impl.Bind(ref.requirement("t10")) {
    verified_by = [impl.file("src/lobby/Lobby.test.tsx", "コード照合後に参加を明示し、準備・退出の確認と古い表示の拒否を検査する。部屋主の復帰時にはコードと注意を表示し、URL欄とコピー操作を出さない。")]
    unverified = [impl.Gap { reason = "実通信、二つのクライアントでの席予約・開始・削除・再戦と競合は未検証。" }]
}
