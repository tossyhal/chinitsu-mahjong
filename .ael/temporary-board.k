import ael.impl
import ael.ref

impl.Bind(ref.component("client")) {
    code = [
        impl.symbol("Board", "src/board/Board.tsx")
        impl.file("src/board/protocol.ts", "席別の表示と確定入力の公開形式。")
        impl.file("src/board/interaction.ts", "公開条件による受付、未確定の選択と重複操作の抑止。")
        impl.file("src/board/tiles.tsx", "索子の仮表示と読み上げ名。")
        impl.file("src/board/board.css", "検証用仮画面の配置。")
    ]
    verified_by = [impl.file("src/board/Board.test.tsx", "公開条件による表示・選択・確定・取消と局末表示を確認する。")]
}

impl.Bind(ref.invariant("no_hints")) {
    verified_by = [impl.file("src/board/Board.test.tsx", "異なる本人の牌でも操作ボタンの表示と公開条件による活性を比較し、正誤を問わず選択できる。")]
}

impl.Bind(ref.requirement("t05")) {
    verified_by = [impl.file("src/board/Board.test.tsx", "チー・ポン・3種の槓は正誤を問わず同じ手順で選択し、加槓にはロンまたは見送りで応答する。")]
    unverified = [impl.Gap { reason = "全種の槓と搶槓応答の実通信を通した対照は未検証。" }]
}

impl.Bind(ref.requirement("t14")) {
    verified_by = [impl.file("src/board/Board.test.tsx", "6ボタンの常設、選択の取消、局面更新・切断時の破棄と同一受付の連打を確認する。")]
    unverified = [impl.Gap { reason = "PC・スマートフォンの実機、画面回転、既定以外の入力方式は未試験。" }]
}
