import ael.impl
import ael.ref

impl.Bind(ref.component("client")) {
    code = [
        impl.symbol("Board", "src/board/Board.tsx")
        impl.symbol("Settlement", "src/board/Settlement.tsx")
        impl.symbol("ReadonlyTile", "src/board/BoardTiles.tsx")
        impl.symbol("Melds", "src/board/BoardTiles.tsx")
        impl.file("src/board/protocol.ts", "席別の表示と確定入力の公開形式。")
        impl.file("src/board/interaction.ts", "公開条件による受付、未確定の選択と重複操作の抑止。")
        impl.file("src/board/gesture.ts", "宣言の長押し、ダブルタップと中断。")
        impl.file("src/board/tiles.tsx", "索子9種類の図柄と読み上げ名。")
        impl.file("src/board/board.css", "藍色の対面卓。縦は山を中央、6宣言を下に置き、横とPCは右にまとめる。")
        impl.file("src/board/waves.svg", "対面卓とロビーの青海波。")
    ]
    verified_by = [
        impl.file("src/board/Board.test.tsx", "公開条件による表示・選択・確定・取消と局末表示を確認する。")
        impl.file("src/board/Draw.test.tsx", "流局申告、局間と次局への画面・通信の遷移を確認する。")
        impl.file("src/board/gesture.test.tsx", "同一対象の押下時間、途中離脱、連続入力と取消を確認する。")
    ]
}

impl.Bind(ref.invariant("no_hints")) {
    verified_by = [
        impl.file("src/board/Board.test.tsx", "異なる本人の牌でも操作ボタンの表示と公開条件による活性を比較し、正誤を問わず選択できる。")
        impl.file("src/board/Draw.test.tsx", "異なる手牌で申告の選択肢が同一であることを確認する。")
    ]
}

impl.Bind(ref.requirement("t08")) {
    verified_by = [impl.file("src/board/Draw.test.tsx", "流局申告、虚偽と両手牌の表示、局間の提案・承認と失効を検証する。")]
}
impl.Bind(ref.requirement("t12")) {
    verified_by = [impl.file("src/board/Draw.test.tsx", "申告中の他席情報を含む不正な受付の拒否を確認する。")]
}
impl.Bind(ref.requirement("t17")) {
    verified_by = [impl.file("src/board/Draw.test.tsx", "共通受付の提出済み通知、同一操作の再送、旧局の入力破棄を確認する。")]
}
impl.Bind(ref.requirement("t05")) {
    verified_by = [impl.file("src/board/Board.test.tsx", "チー・ポン・3種の槓は正誤を問わず同じ手順で選択し、加槓にはロンまたは見送りで応答する。")]
    unverified = [impl.Gap { reason = "全種の槓と加槓への応答の実通信を通した対照は未検証。" }]
}

impl.Bind(ref.requirement("t14")) {
    verified_by = [
        impl.file("src/board/Board.test.tsx", "6ボタンの常設、山の残り枚数と基本・考慮時間の表示、選択の取消、局面更新・切断時の破棄と同一受付の連打を確認する。")
        impl.file("src/board/Draw.test.tsx", "流局申告と局間の残り時間、申告の確定方法・連打と局間の古い入力の破棄を確認する。")
        impl.file("src/board/gesture.test.tsx", "長押し3種・ダブルタップ・通常クリックを模擬し、中断時に確定しないことを確認する。")
    ]
    unverified = [impl.Gap { reason = "PC・スマートフォン実機での各入力方式、画面回転・復帰と連打の組み合わせは未検証。" }]
}
