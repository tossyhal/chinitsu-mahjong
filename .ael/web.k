import ael.impl
import ael.ref

impl.Bind(ref.component("client")) {
    owns = [impl.glob("src/**"), impl.glob("index.html"), impl.glob("public/**"), impl.glob("vite.config.ts"), impl.glob("vitest.config.ts")]
    code = [
        impl.file("index.html", "アプリの起動と端末向けアイコン・マニフェストの参照。")
        impl.file("public/manifest.webmanifest", "ホーム起動時のパス、表示方式、縦横の指定とアイコン。")
        impl.file("src/index.tsx", "Solid の起動点。")
        impl.file("src/App.tsx", "セッション確認、ロビー、席別の対局盤と対戦結果を接続状態に応じて切り替える。")
        impl.file("src/app.css", "起動画面、画面端の余白と各画面共通の意匠。")
    ]
    verified_by = [
        impl.file("src/App.test.tsx", "起動画面の見出しと接続確認の案内を確認する。")
        impl.file("src/pwa.test.tsx", "アプリの起動指定とホーム画面用のPNGを検査する。")
    ]
}

impl.Bind(ref.requirement("t14")) {
    verified_by = [
        impl.file("src/pwa.test.tsx", "縦横を固定しない単独起動、招待を含まない起動パス、アイコンの実寸を確認する。")
        impl.file("src/client.test.tsx", "起動中に届いた招待をURLから取り除き、既存の席や表示中の結果を保護する。未着席時の確認、認証や参加との競合、旧プレビューの遅着と破棄を検査する。")
    ]
    unverified = [
        impl.Gap { reason = "実機での縦横の卓配置と画面端の余白、インストール、ホーム起動、回転、オフライン時の挙動は未検証。" }
        impl.Gap { reason = "招待リンクが起動中のPWAに渡されるかどうかは端末ごとに未検証。" }
    ]
}

impl.Bind(ref.component("gateway")) {
    owns = [impl.glob("worker/index.ts"), impl.glob("cloudflare.config.ts")]
    code = [impl.file("worker/index.ts", "疎通確認とゲストセッションの HTTP 窓口。")]
    verified_by = [impl.file("worker/index.test.ts", "疎通応答、許可しないメソッドと未知のパスを確認する。")]
}
