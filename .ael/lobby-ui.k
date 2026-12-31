import ael.impl
import ael.ref

impl.Bind(ref.component("client")) {
    code = [
        impl.symbol("Lobby", "src/lobby/Lobby.tsx")
        impl.symbol("RenameForm", "src/lobby/AccountPanels.tsx")
        impl.symbol("modeLabels", "src/modes.ts")
        impl.file("src/input-settings.ts", "端末の設定を検証して読み書きし、保存済みの値をタブごとに保持する。")
        impl.file("src/lobby/InputSettings.tsx", "対局前の操作設定を編集し、明示的に保存する。")
        impl.file("src/lobby/protocol.ts", "ロビーの表示状態と親に渡すコマンドの形式。")
        impl.file("src/lobby/interaction.ts", "未確定の確認、古い表示の拒否と重複操作の抑止。")
        impl.symbol("validNickname", "src/lobby/interaction.ts")
        impl.file("src/lobby/lobby.css", "ロビー、招待、待機室、設定と戦績の配置。")
    ]
    verified_by = [
        impl.file("src/lobby/Appearance.test.tsx", "対局形式の説明、招待コード欄と設定の見出しを確認する。")
        impl.file("src/lobby/Lobby.test.tsx", "状態遷移、確認と取消、表示内容、処理中と失敗後の操作を検査する。")
        impl.file("src/lobby/InputSettings.test.tsx", "操作設定の復元、保存失敗、別タブとの分離とロビーでの表示を確認する。")
    ]
}

impl.Bind(ref.requirement("t14")) {
    verified_by = [impl.file("src/lobby/InputSettings.test.tsx", "全設定の保存と復元、不正な値を既定に戻すことを確認する。")]
    unverified = [impl.Gap { reason = "端末への保存と復元のみ。実機での打牌・摸牌・宣言は対象外。" }]
}

impl.Bind(ref.requirement("t13")) {
    verified_by = [impl.file("src/lobby/Lobby.test.tsx", "設定からの名前変更、取消、入力検査、再試行、本人変更時の下書き破棄を確認する。 Tests startup and nickname validation without Intl.Segmenter.")]
}

impl.Bind(ref.requirement("t10")) {
    verified_by = [impl.file("src/lobby/Lobby.test.tsx", "コード照合後に参加を明示し、準備・退出の確認と古い表示の拒否を検査する。部屋主の復帰時にはコードと注意を表示し、URL欄とコピー操作を出さない。")]
    unverified = [impl.Gap { reason = "実通信、二つのクライアントでの席予約・開始・削除・再戦と競合は未検証。" }]
}
