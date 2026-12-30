import ael.impl
import ael.ref

impl.Bind(ref.component("rules")) {
    owns = [impl.glob("engine/src/**")]
    code = [
        impl.symbol("Round", file="engine/src/round.rs")
        impl.symbol("Deal", file="engine/src/tiles.rs")
        impl.symbol("is_complete", file="engine/src/hand.rs")
        impl.symbol("any_decomposition", file="engine/src/hand.rs")
        impl.symbol("waits", file="engine/src/hand.rs")
    ]
    verified_by = [
        impl.file("engine/tests/exhaustive.rs", "門前・槓なしの全牌姿と各待ち集合を独立構成した参照結果に照合する。")
        impl.file("engine/tests/round.rs", "配牌から宣言・応答・チョンボまで実牌と点数の保存則を確認する。")
        impl.file("engine/tests/round/scoring.rs", "和了牌の割当と役の選択、精算後の実牌と点数の保存則を確認する。")
    ]
}

impl.Bind(ref.component("rules").operation("judge")) {
    code = [
        impl.symbol("Round::apply", file="engine/src/round.rs")
        impl.symbol("Response", file="engine/src/round.rs")
        impl.symbol("Round::respond", file="engine/src/round.rs")
        impl.symbol("Round::check_response_selection", file="engine/src/round.rs")
        impl.symbol("Round::claim", file="engine/src/round.rs")
        impl.symbol("Round::move_claimed_tiles", file="engine/src/round.rs")
    ]
    verified_by = [
        impl.file("engine/tests/round.rs", "T01〜T04の基本経路、リーチ競合とフリテンを検証する。")
        impl.file("engine/tests/round_calls_and_balances.rs", "応答時のエラー優先順と、チー・ポン・大明槓における実牌の移動を検査する。")
    ]
    unverified = [impl.Gap { reason = "全公開条件と通信層の組み合わせは未検証。" }]
}

impl.Bind(ref.component("rules").operation("settle")) {
    code = [
        impl.symbol("Round::win", file="engine/src/round.rs")
        impl.symbol("Round::chombo_balances", file="engine/src/round.rs")
        impl.symbol("settlement_from_round", file="engine/src/match_play.rs")
        impl.symbol("settle_exhaustive_draw", file="engine/src/match_play.rs")
        impl.symbol("advance", file="engine/src/match_play.rs")
        impl.symbol("Round::score", file="engine/src/round/scoring.rs")
        impl.symbol("Round::score_shape", file="engine/src/round/scoring.rs")
    ]
    verified_by = [
        impl.file("engine/tests/round/scoring.rs", "T06・T19の和了精算、高点法、役の複合・排他と鳴きによる一発消滅を検証する。")
        impl.file("engine/tests/round.rs", "九蓮の精算、リーチとの競合、チョンボの支払いと当局供託返却を検証する。")
        impl.file("engine/tests/match_play.rs", "流局時の申告・虚偽、再局と3形式での次局・終了、供託を含む点数保存を検証する。")
        impl.file("engine-wasm/tests/wasm.test.mjs", "流局と再局の精算をネイティブ版と実Wasmで比較する。")
    ]
}

impl.Bind(ref.requirement("t01")) {
    verified_by = [impl.file("engine/tests/round.rs", "36枚の配牌、摸打牌、ロン、チーと多数の手順で実牌を数える。")]
    unverified = [impl.Gap { reason = "実回線での槓と複数局をまたぐ再接続の保存則は未検証。" }]
}

impl.Bind(ref.requirement("t02")) {
    verified_by = [impl.file("engine/tests/round.rs", "仕様のA・B対照でツモとチョンボを判定する。")]
    unverified = [impl.Gap { reason = "実機と実回線で画面と卓を通し、宣言前の操作画面・期限・通信の種類を対照することは未検証。" }]
}

impl.Bind(ref.requirement("t03")) {
    verified_by = [impl.file("engine/tests/round.rs", "正誤ロン、捨て牌・同巡・リーチ後フリテンとツモを検証する。")]
    unverified = [impl.Gap { reason = "見逃し後の通信・復帰時の非開示は未検証。" }]
}

impl.Bind(ref.requirement("t04")) {
    verified_by = [impl.file("engine/tests/round.rs", "正誤ロン、見送りと誤チーの順序および当局供託の返却を検証する。")]
    unverified = [impl.Gap { reason = "リーチ宣言牌への応答の全組み合わせを実通信では未検証。" }]
}

impl.Bind(ref.requirement("t06")) {
    verified_by = [impl.file("engine/tests/round/scoring.rs", "C＋5の子7翻・8翻と親倍満、同翻のロン・ツモ、本場と当局・過去供託の一括精算を確認する。")]
}

impl.Bind(ref.requirement("t19")) {
    verified_by = [
        impl.file("engine/tests/round/scoring.rs", "七対子と二盃口の同額時の選択、和了牌割当、鳴きでの一発消滅と槓なしの3倍・4倍役満を検証する。")
        impl.file("engine/tests/round.rs", "天和と純正九蓮宝燈を複合した親3倍役満の支払いと負の残高を検証する。")
    ]
}
