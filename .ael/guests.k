import ael.ref
import ael.impl

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob("worker/accounts/guests.ts"), impl.glob("worker/accounts/guests.sql")]
}

impl.Bind(ref.component("accounts").operation("authorize")) {
    code = [
        impl.symbol("createGuest", "worker/accounts/guests.ts")
        impl.symbol("authenticateGuest", "worker/accounts/guests.ts")
        impl.file("worker/accounts/guests.sql", "ゲストの本人情報・セッション・初期戦績を一括で登録する。")
    ]
    verified_by = [impl.file("worker/accounts/guests.test.ts", "T13・T21：SQLiteで表示名、初期戦績、発行失敗時の取り消し、Cookieの重複・改変、再起動後の期限と世代失効を検証する。")]
    unverified = [impl.Gap { reason = "実D1、複数タブでの同時登録、旧タブ・卓への失効反映、席予約、パスキー、本人切替・退会の統合は未検証。" }]
}
