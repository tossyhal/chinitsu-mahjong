import ael.impl
import ael.ref

impl.Bind(ref.component("rules")) {
    owns = [impl.glob("engine-wasm/src/**")]
    code = [
        impl.symbol("evaluate", file="engine-wasm/src/lib.rs")
        impl.symbol("createRoundEngine", file="engine-wasm/src/bridge.ts")
        impl.symbol("encodeRequest", file="engine-wasm/src/bridge.ts")
        impl.file("engine-wasm/tests/support/native.rs", "Native replay framing helper used by the Wasm tests.")
    ]
    verified_by = [
        impl.file("engine-wasm/tests/boundary.rs", "不正な実牌IDを裁定結果と区別する。")
        impl.file("engine-wasm/tests/wasm.test.mjs", "T01〜T04の代表局面と不正入力をネイティブと Wasm で比較する。")
        impl.file("engine-wasm/tests/support/native.rs", "Native replay framing helper exercised by the Wasm tests.")
    ]
}

impl.Bind(ref.requirement("t01")) {
    verified_by = [impl.file("engine-wasm/tests/wasm.test.mjs", "代表配牌・摸牌・流局の保存則をネイティブと Wasm で比較する。")]
}

impl.Bind(ref.requirement("t02")) {
    verified_by = [impl.file("engine-wasm/tests/wasm.test.mjs", "正誤ツモと途中局面をネイティブと Wasm で比較する。")]
}

impl.Bind(ref.requirement("t03")) {
    verified_by = [impl.file("engine-wasm/tests/wasm.test.mjs", "正誤ロンと捨て牌フリテンをネイティブと Wasm で比較する。")]
}

impl.Bind(ref.requirement("t04")) {
    verified_by = [impl.file("engine-wasm/tests/wasm.test.mjs", "宣言牌へのロン・見送り・誤チーの優先順を比較する。")]
}
