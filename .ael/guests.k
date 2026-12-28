import ael.ref
import ael.impl

impl.Bind(ref.component("accounts")) {
    owns = [impl.glob("worker/accounts/guests.ts"), impl.glob("worker/accounts/guests.sql"), impl.glob("worker/accounts/nickname-version.sql")]
}

impl.Bind(ref.component("accounts").operation("authorize")) {
    code = [
        impl.symbol("createGuest", "worker/accounts/guests.ts")
        impl.symbol("authenticateGuest", "worker/accounts/guests.ts")
        impl.symbol("renameGuest", "worker/accounts/guests.ts")
        impl.file("worker/accounts/nickname-version.sql", "名前の最終変更時刻を編集時の版と頻度制限に使う。")
        impl.file("worker/accounts/guests.sql", "ゲストの本人情報・セッション・初期戦績を一括で登録する。")
    ]
    verified_by = [impl.file("worker/accounts/guests.test.ts", "T13・T21：SQLiteで表示名の登録・変更、初期戦績、発行失敗時の取り消し、Cookieの重複・改変、再起動後の期限と世代失効を検証する。")]
    unverified = [impl.Gap { reason = "実D1、複数タブでの同時登録、旧タブ・卓への失効反映、席予約、パスキー、本人切替・退会の統合は未検証。" }]
}

impl.Bind(ref.requirement("t13")) {
    verified_by = [
        impl.file("worker/accounts/guests.test.ts", "本人のID・セッション・戦績を変えず、登録と同じ文字制限で名前を変更する。")
        impl.file("worker/room-gateway.test.ts", "認証後に名前変更と席予約が先行しても、未確定の席を古い名前で復元しない。")
        impl.file("tests/table.test.mjs", "実通信で変更後の再開、戦績維持、同名の参加、待機・対戦中の変更拒否を検査する。")
    ]
}

impl.Bind(ref.requirement("t21")) {
    verified_by = [
        impl.file("worker/gateway.test.ts", "送信元、現セッション、編集開始時の版が一致しない名前変更を拒否する。")
        impl.file("worker/accounts/guests.test.ts", "認証後の失効、削除、世代交代、競合で名前を上書きしない。")
        impl.file("tests/table.test.mjs", "古いタブからの再送と短時間の連続変更を拒否する。")
    ]
    unverified = [impl.Gap { reason = "パスキー、休眠中の失効・退会とバックアップ復元は名前変更試験の対象外。" }]
}
