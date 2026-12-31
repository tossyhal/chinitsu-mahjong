import ael.ref
import ael.impl

impl.Bind(ref.component("gateway")) {
    owns = [impl.glob("worker/entry.ts"), impl.glob("worker/room-gateway.ts"), impl.glob("worker/wasm.d.ts")]
    code = [
        impl.file("worker/entry.ts", "Worker と卓のエクスポート。")
        impl.symbol("roomCommand", "worker/room-gateway.ts")
        impl.symbol("isRoomInput", "worker/room-gateway.ts")
        impl.symbol("connect", "worker/room-gateway.ts")
    ]
    verified_by = [
        impl.file("worker/room-gateway.test.ts", "送信元、公開セッション識別子、卓、確定した席予約と待機操作の接続IDの照合。再読込時は同じ待機卓の部屋主本人であることを再照合して既存コードだけを返す。")
        impl.file("worker/ingress-gateway.test.ts", "卓入力の優先順と、復旧・待機・ソケット・削除・ログインの各転送を検査する。")
    ]
}

impl.Bind(ref.component("gateway").operation("admit")) {
    code = [impl.symbol("roomCommand", "worker/room-gateway.ts"), impl.symbol("connect", "worker/room-gateway.ts")]
    verified_by = [
        impl.file("tests/table.test.mjs", "ローカルD1のゲスト登録、招待の確認・参加、両席の準備から実卓を開始する。")
        impl.file("worker/room-gateway.test.ts", "待機中の部屋主の復帰と、卓応答後の予約・セッション照合および非開示を検証する。 After a socket conflict, recheck seat release and session identity before returning the original room's retained result.")
    ]
}

impl.Bind(ref.component("table")) {
    owns = [impl.glob("worker/table/room.ts"), impl.glob("worker/table/transport.ts"), impl.glob("worker/table/ingress.ts"), impl.glob("worker/table/completion.ts"), impl.glob("worker/table/delivery.ts")]
    code = [
        impl.file("worker/table/room.ts", "SQLite-backed DO で待機と現局を保存し、認証済み接続・操作・Alarm を直列処理する。 Enforce socket limits before storage and discard stale events before window updates. Eligible beta resumes commit an authenticated receipt before table changes; provisional disconnect losses are fenced before saving. Compare and seal critical resume windows before later inputs or clock changes. Replay an earlier decisive resume or held presence event before later inputs. Start recording absences in D1 before saving the table, correct later saved times from D1 before any loss, and interrupt without a loss when the order cannot be proven.")
        impl.symbol("completeMatch", "worker/table/completion.ts")
        impl.symbol("ensureCleanupAlarm", "worker/table/completion.ts")
        impl.symbol("deliveryTarget", "worker/table/delivery.ts")
        impl.symbol("isCurrent", "worker/table/transport.ts")
        impl.symbol("socketIntent", "worker/table/transport.ts")
        impl.symbol("acceptsMessage", "worker/table/transport.ts")
        impl.symbol("tableRoute", "worker/table/ingress.ts")
        impl.symbol("recoveryRequest", "worker/table/ingress.ts")
        impl.symbol("lobbyRequest", "worker/table/ingress.ts")
        impl.symbol("socketRequest", "worker/table/ingress.ts")
        impl.symbol("loginRequest", "worker/table/ingress.ts")
        impl.symbol("deletionRequest", "worker/table/ingress.ts")
    ]
    verified_by = [
        impl.file("worker/table/transport.test.ts", "接続要求、予約・世代・期限、受信サイズと頻度を照合する。")
        impl.file("worker/table/room.wasm.test.mts", "Use SQLite to test beta receipt and held event ordering across failed writes, lost responses, recreation, recovery, messages and alarms. Check limits during storage failures, stale socket events, cleanup handoff and non-beta socket and room-read behavior.")
        impl.file("worker/table/completion.test.ts", "戦績記録、失敗時の扱い、再試行、終了通知と清掃を検査する。")
        impl.file("worker/table/delivery.test.ts", "操作前の状態と保存後の状態から通知先を選ぶことを検査する。")
        impl.file("worker/table/ingress.test.ts", "内部要求の正確な形式と、待機経路へのフォールバックを含む経路の優先順を検査する。")
        impl.file("tests/table.test.mjs", "cf dev で2クライアント、実Wasm、D1、DO、WebSocket を接続して検証する。")
        impl.file("tests/table-rig.mjs", "隔離した卓試験の起動、障害注入と後片付けを提供する。")
    ]
}

impl.Bind(ref.component("table").operation("presence_changed")) {
    code = [impl.file("worker/table/room.ts", "復帰保存後に現世代の接続がなければ、受け入れ失敗時・巡回・切断通知・Alarm・再接続・ログイン時に照合する。")]
    verified_by = [
        impl.file("tests/table.test.mjs", "一時環境で復帰保存後に同期応答を失わせ、旧世代に操作権を戻さず接続状態を復旧する。")
        impl.file("worker/table/room.wasm.test.mts", "Check beta resume admission, synchronous confirmation, held close and alarm events, decisive resumes and disconnect loss fencing. Test both-seat window CAS races, stale admission rejection and original event-time ordering. Restore the original both-missing start before later inputs when confirmation fails; retain the saved generation. Correct absence times lost by failed saves, retry unavailable observations, and interrupt on contradictory receipts or unproven peer presence.")
    ]
}

impl.Bind(ref.requirement("t10")) {
    verified_by = [
        impl.file("tests/table.test.mjs", "招待確認、URLトークンとコードによる同時参加、二重着席の拒否、退出・再入室での準備解除、削除後の予約と招待の失効。最後の準備と削除は片方だけ成立し、両席の戦績と解放が結果に一致する。残り5秒の予約から復帰し、両席が接続中でも待機期限にAlarmで失効を通知し、戦績を付けず招待・両席・卓を解放することを確認する。 ReadyLoss: recover ready notifications after a lost synchronization response.")
        impl.file("worker/room-gateway.test.ts", "部屋主の待機室再読込で既存コードだけを返し、別タブの改名・着席や作成応答消失後の復帰と作成時の応答維持を確認する。")
    ]
}
impl.Bind(ref.requirement("t11")) {
    verified_by = [
        impl.file("tests/table.test.mjs", "復帰保存後の同期応答消失から再接続しても、元の判断と期限を維持する。 TxRollback: a failed resume transaction does not become a disconnect loss.")
        impl.file("worker/table/room.wasm.test.mts", "A failed initial socket reconciliation is not retried in the same fetch.")
    ]
}
impl.Bind(ref.requirement("t12")) {
    verified_by = [
        impl.file("tests/table.test.mjs", "初回・打牌・見送り摸牌・引き継ぎ後に相手の手牌IDと操作IDを送らない。座席の自己申告・他席の牌・改変点数・旧版・矛盾する再送を拒否し、同一操作の再送で二重進行や誤罰がないことを精算まで確認する。")
        impl.file("worker/room-gateway.test.ts", "部屋主以外、異なる卓・席、待機以外、照合失敗にはコードを返さず、卓への送信に招待情報を含めない。")
        impl.file("worker/table/room.wasm.test.mts", "Enforce socket size and rate limits before storage even during read failures; reject unattached or unauthorized socket events.")
    ]
}
impl.Bind(ref.requirement("t13")) {
    verified_by = [impl.file("tests/table.test.mjs", "一時DBで対戦中にゲストセッションの期限を迎えると、HTTPでの再開・状態取得と卓への再接続を拒否する。")]
}
impl.Bind(ref.requirement("t17")) {
    verified_by = [
        impl.file("tests/table.test.mjs", "見送り前後の引き継ぎで元の受付と期限を維持し、確定済みの操作は再適用しない。復帰保存直後の障害を含め旧世代の自動復帰を拒否し、旧接続や別席からの準備・部屋削除も拒否する。")
        impl.file("worker/room-gateway.test.ts", "待機操作は未確定席や接続IDの欠落を拒否し、認証済みセッションの世代を卓へ渡す。")
        impl.file("worker/table/room.wasm.test.mts", "Authenticate stale reconnects before sending replaced; old messages and closes do not advance the resume window.")
    ]
}
impl.Bind(ref.requirement("t21")) {
    verified_by = [impl.file("tests/table.test.mjs", "接続済みでもセッション期限後の降参には失効を通知し、相手の有効な降参だけを戦績に反映する。")]
}
impl.Bind(ref.requirement("t22")) {
    verified_by = [
        impl.file("tests/table.test.mjs", "復帰直後の同期不能で残った現世代の不在を、独立巡回または相手の切断で検出する。片側の期限にAlarmで初めて検出した場合は障害無効とし戦績を加算しない。 TxRollback: a failed resume transaction is invalidated at the original disconnect deadline.")
        impl.file("worker/table/room.wasm.test.mts", "A failed initial socket reconciliation is not retried in the same fetch.")
    ]
}
impl.Bind(ref.requirement("t23")) {
    verified_by = [impl.file("tests/table.test.mjs", "ローカルの実接続を双方とも閉じ、10秒経過後の無効と両者の再着席を確認する。復帰保存後に新しい接続がないときも、双方不在で無効となり戦績に反映しない。")]
    unverified = [impl.Gap { reason = "実回線の断線検出、本番環境での休眠・復元・期限競合、無効通知の清掃と独立した再試行経路は未検証。" }]
}
