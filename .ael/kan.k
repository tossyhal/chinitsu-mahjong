import ael.impl
import ael.ref

impl.Bind(ref.component("rules").operation("judge")) {
    code = [
        impl.symbol("Round::open_kan", file="engine/src/round/kan.rs")
        impl.symbol("Round::closed_kan", file="engine/src/round/kan.rs")
        impl.symbol("Player::fixed_triplet", file="engine/src/round/kan.rs")
        impl.symbol("Round::declare_added_kan", file="engine/src/round/kan.rs")
        impl.symbol("Round::complete_added_kan", file="engine/src/round/kan.rs")
        impl.symbol("Player::miss_ron", file="engine/src/round.rs")
    ]
    verified_by = [impl.file("engine/tests/round/kan.rs", "槓の成立と保留、誤宣言、山の末尾からの嶺上取得と宣言の優先順を確認する。")]
}
impl.Bind(ref.component("rules").operation("settle")) {
    code = [impl.symbol("WinningShape::add_yaku", file="engine/src/round/scoring.rs")]
    verified_by = [impl.file("engine/tests/round/kan.rs", "門前・暗刻・槓子の区別、最終牌と一発、複合役満を確認する。")]
}
impl.Bind(ref.requirement("t01")) {
    verified_by = [
        impl.file("engine/tests/round/kan.rs", "3種の槓を含む各遷移で実牌を数える。")
        impl.file("worker/table/seat-view.test.ts", "暗槓を含む面子と鳴かれた牌の対応、加槓保留中の実牌と席別の表示を検査する。")
        impl.file("worker/table/hand.wasm.test.mts", "連続暗槓の実牌数と嶺上取得、加槓の保留中に引き継いだ両席の表示を確認する。")
    ]
}
impl.Bind(ref.requirement("t04")) {
    verified_by = [impl.file("worker/table/hand.wasm.test.mts", "リーチ宣言牌への誤大明槓で聴牌判定と罰金の順序、山と当局の供託を照合する。")]
}
impl.Bind(ref.requirement("t05")) {
    verified_by = [
        impl.file("engine/tests/hand.rs", "槓子を1面子と数え、4枚使った牌を待ちから除く。")
        impl.file("engine/tests/round/kan.rs", "リーチ後の全分解と待ち、4槓の上限、実牌・ポンの指定を確認する。")
        impl.file("engine/tests/round/kan_state.rs", "親子それぞれで和了形の有無を変え、加槓への誤ロンと見送りを対照する。")
        impl.file("engine-wasm/tests/wasm.test.mjs", "3種の槓、リーチ後の暗槓と不正なバイナリ入力をネイティブ版と比較する。")
        impl.file("worker/table/round-actions.test.ts", "ポンの指定、槓の総数、残り山、リーチだけで決まる受付と、実牌の所有・重複を検証する。")
        impl.file("worker/table/hand.wasm.test.mts", "3種の槓、リーチ後の暗槓の対照、加槓の見送り・時間切れ・誤ロンを実Wasmで照合する。")
        impl.file("tests/table.test.mjs", "誤暗槓を実通信で確認し、重複牌の棄却と正規の選択手順による罰金、復帰後の精算を区別する。")
    ]
}
impl.Bind(ref.requirement("t12")) {
    verified_by = [impl.file("worker/table/seat-view.test.ts", "加槓の公開牌が手牌かツモ牌かで相手向けの表示が変わらない。")]
}
impl.Bind(ref.requirement("t18")) {
    verified_by = [
        impl.file("engine/tests/round/kan.rs", "加槓を見送った直後の別の待ちへのロンと、合法打牌がないチーを罰する。")
        impl.file("engine/tests/round/kan_state.rs", "捨て牌フリテンと重複する同巡内フリテンの発生・継続・解除を内部状態で確認する。")
        impl.file("worker/table/hand.wasm.test.mts", "3副露後の誤チーと禁止打牌を区別し、打牌確定で同巡内フリテンが解けることを確認する。")
    ]
}
impl.Bind(ref.requirement("t19")) {
    verified_by = [
        impl.file("engine/tests/round/kan.rs", "槓と一発、嶺上開花と海底・河底、三槓子と四槓子を検証する。")
        impl.file("engine/tests/round/kan_state.rs", "加槓へのロンでは応答者だけが誤ロンとなり、ポン・一発・山を維持する。見送り時だけ槓を成立させる。")
        impl.file("src/result/Result.test.tsx", "四槓子で飛び終了した対戦結果に暗槓4組の実牌を表示する。")
        impl.file("engine-wasm/tests/wasm.test.mjs", "4倍役満と最終嶺上・河底の採点をネイティブ版と比較する。")
        impl.file("worker/table/hand.wasm.test.mts", "4倍役満と飛び、加槓への誤ロン時にポンと山を維持することを確認する。")
    ]
}
