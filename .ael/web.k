import ael.impl
import ael.ref

impl.Bind(ref.component("client")) {
    owns = [impl.glob("src/**"), impl.glob("vite.config.ts"), impl.glob("vitest.config.ts")]
    code = [
        impl.file("src/index.tsx", "Solid の起動点。")
        impl.file("src/App.tsx", "セッション確認、仮ロビー、席別の対局盤を接続状態に応じて切り替える。")
    ]
    verified_by = [impl.file("src/App.test.tsx", "仮画面の見出しと開発中の案内を確認する。")]
}

impl.Bind(ref.component("gateway")) {
    owns = [impl.glob("worker/index.ts"), impl.glob("cloudflare.config.ts")]
    code = [impl.file("worker/index.ts", "疎通確認とゲストセッションの HTTP 窓口。")]
    verified_by = [impl.file("worker/index.test.ts", "疎通応答、許可しないメソッドと未知のパスを確認する。")]
}
