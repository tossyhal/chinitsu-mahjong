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
        impl.symbol("Round::respond", file="engine/src/round.rs")
        impl.symbol("Round::claim", file="engine/src/round.rs")
    ]
    verified_by = [impl.file("engine/tests/round.rs", "T01〜T04の基本経路、リーチ競合とフリテンを検証する。")]
    unverified = [impl.Gap { reason = "槓・搶槓・リーチ後の暗槓、全公開条件と通信層の検証は未実装。" }]
}

impl.Bind(ref.component("rules").operation("settle")) {
    code = [
        impl.symbol("Round::win", file="engine/src/round.rs")
        impl.symbol("Round::score", file="engine/src/round/scoring.rs")
        impl.symbol("Round::score_shape", file="engine/src/round/scoring.rs")
    ]
    verified_by = [
        impl.file("engine/tests/round/scoring.rs", "T06・T19の和了精算、高点法、役の複合・排他と鳴きによる一発消滅を検証する。")
        impl.file("engine/tests/round.rs", "九蓮の精算、リーチとの競合、チョンボの支払いと当局供託返却を検証する。")
    ]
    unverified = [impl.Gap { reason = "槓を含む精算、流局申告、飛びと次局・対戦終了の決定は未実装。" }]
}

impl.Bind(ref.requirement("t01")) {
    verified_by = [impl.file("engine/tests/round.rs", "36枚の配牌、摸打牌、ロン、チーと多数の手順で実牌を数える。")]
    unverified = [impl.Gap { reason = "槓と再接続を挟む保存則は未実装。" }]
}

impl.Bind(ref.requirement("t02")) {
    verified_by = [impl.file("engine/tests/round.rs", "仕様のA・B対照でツモとチョンボを判定する。")]
    unverified = [impl.Gap { reason = "宣言前のUI・期限・通信の対照は画面と卓が未実装のため未検証。" }]
}

impl.Bind(ref.requirement("t03")) {
    verified_by = [impl.file("engine/tests/round.rs", "正誤ロン、捨て牌・同巡・リーチ後フリテンとツモを検証する。")]
    unverified = [impl.Gap { reason = "見逃し後の通信・復帰時の非開示は未検証。" }]
}

impl.Bind(ref.requirement("t04")) {
    verified_by = [impl.file("engine/tests/round.rs", "正誤ロン、見送りと誤チーの順序および当局供託の返却を検証する。")]
    unverified = [impl.Gap { reason = "大明槓など未実装の応答と実通信は未検証。" }]
}

impl.Bind(ref.requirement("t06")) {
    verified_by = [impl.file("engine/tests/round/scoring.rs", "C＋5の子7翻・8翻と親倍満、同翻のロン・ツモ、本場と当局・過去供託の一括精算を確認する。")]
}

impl.Bind(ref.requirement("t19")) {
    verified_by = [
        impl.file("engine/tests/round/scoring.rs", "七対子と二盃口の同額時の選択、和了牌割当、鳴きでの一発消滅と槓なしの3倍・4倍役満を検証する。")
        impl.file("engine/tests/round.rs", "天和と純正九蓮宝燈を複合した親3倍役満の支払いと負の残高を検証する。")
    ]
    unverified = [impl.Gap { reason = "§10.2の四槓子を含む4倍役満、搶槓・嶺上・槓後の河底、飛びによる対戦終了は未実装。" }]
}
