import ael.impl
import ael.ref

impl.Bind(ref.component("gateway")) {
    owns = [impl.glob("worker/gateway.ts")]
    code = [impl.symbol("session", "worker/gateway.ts")]
    verified_by = [impl.file("worker/gateway.test.ts", "ゲスト登録・再開・名前変更のHTTP入口で送信元・CSRF対策・本文の上限とエラー応答を検査する。")]
}

impl.Bind(ref.component("gateway").operation("admit")) {
    code = [impl.symbol("session", "worker/gateway.ts")]
    verified_by = [impl.file("worker/gateway.test.ts", "閲覧では登録せず、現在のセッションを別IDに切り替えない。照合障害と未認証を区別する。")]
    unverified = [impl.Gap { reason = "実サービスの認証・世代失効、負荷に応じた受付制限と障害復旧は未検証。" }]
}
