import ael
import ael.ref
import packs.security as security

ael.Operation(ref.component("gateway"), "admit") {
    title = "入室と開始"
    statement = "本人確認と空席確保を行い、公開条件と両席の準備が揃ったときに対戦を開始する。"
    calls = [ref.component("accounts").operation("authorize")]
    pre = ["招待の閲覧ではなく参加操作がある。"]
    errors = {
        full = "席を割り当てず、再接続は招待によらず本人と席を照合する。"
        capacity = "枠不足なら新規・再戦を止め、進行卓の復帰を優先する。"
    }
    satisfies = [ref.requirement("t10"), ref.requirement("t22")]
}

ael.Operation(ref.component("accounts"), "authorize") {
    title = "本人と席の確認"
    statement = "ゲストの登録、既存IDへの切替、鍵の更新、席予約を区別してセッションを検証する。"
    reads = [ref.component("accounts").state("registry")]
    writes = [ref.component("accounts").state("registry")]
    post = ["別IDの自動統合はなく、着席中の本人は切り替わらない。"]
    errors = { expired = "旧世代と使用済みチャレンジを拒否する。" }
    satisfies = [ref.requirement("t13"), ref.requirement("t21")]
}

ael.Operation(ref.component("table"), "accept") {
    title = "操作の受付"
    statement = "卓は未信頼の入力を認証済みの席・接続世代と照合し、受付時刻と操作の一意性を検証する。"
    interface = ref.interface("seat_protocol")
    reads = [ref.component("table").state("match"), ref.component("table").state("presence")]
    calls = [ref.component("rules").operation("judge")]
    preserves = [ref.invariant("receipt_before_penalty")]
    errors = {
        stale = "旧世代・旧受付・権限外の操作は棄却。正誤は判定しない。"
        duplicate = "同じ受付の同じ確定入力は最新の本人向け状態を返し再実行しない。"
        late = "期限ちょうど以降は無入力と同じ通常の時間切れ処理にする。"
    }
    satisfies = [ref.requirement("t12"), ref.requirement("t17")]
}
security.Label(ref.component("table").operation("accept")) {
    sanitizes = [ref.invariant("receipt_before_penalty")]
}

ael.Operation(ref.component("rules"), "judge") {
    title = "宣言と手番の裁定"
    statement = "リーチ宣言牌へのロンを最優先し、鳴きの構成、見逃し、フリテン、槓の成立と誤宣言を判定する。"
    pre = ["手動宣言の正誤は受付後にのみ判定する。"]
    post = ["誤宣言も有効な局結果を生み、単なる通信エラーとして差し戻さない。"]
    effects = { forbids = ["io", "blocking"] }
    preserves = [ref.invariant("tiles_and_points")]
    satisfies = [ref.requirement("t01"), ref.requirement("t03"), ref.requirement("t04"), ref.requirement("t05"), ref.requirement("t18")]
}

ael.Operation(ref.component("rules"), "settle") {
    title = "局の一括精算"
    statement = "局結果を一つに確定し、精算、飛び、チョンボ再局、通常の終了判定の順に処理する。"
    effects = { forbids = ["io", "blocking"] }
    post = ["0点では飛ばない。再局時は親・本場を保ち、局IDを変える。"]
    preserves = [ref.invariant("tiles_and_points")]
    satisfies = [ref.requirement("t06"), ref.requirement("t07"), ref.requirement("t08"), ref.requirement("t15"), ref.requirement("t19")]
}

ael.Operation(ref.component("table"), "commit") {
    title = "裁定の永続化"
    statement = "卓は必要な精算を適用し、局面、版、既存の期限と再送防止情報を一括で保存する。"
    calls = [ref.component("rules").operation("settle")]
    writes = [ref.component("table").state("match")]
    effects = ["io"]
    preserves = [ref.invariant("commit_before_send")]
    errors = { persistence = "未保存の結果を通知せず、最後に保存した版と照合する。" }
}

ael.Operation(ref.component("table"), "render_seat") {
    title = "席別の配信"
    statement = "初回・差分・復帰のすべてで、確定した局面から本人に公開できる情報だけを構成する。"
    reads = [ref.component("table").state("match")]
    preserves = [ref.invariant("no_hints"), ref.invariant("commit_before_send")]
    satisfies = [ref.requirement("t02"), ref.requirement("t12")]
}

ael.Flow("confirmed_action") {
    title = "確定入力の処理順"
    statement = "卓は有効な入力の裁定を保存した後に限り席ごとに確定結果を通知する。"
    mode = "pipeline"
    steps = [
        ref.component("table").operation("accept")
        ref.component("table").operation("commit")
        ref.component("table").operation("render_seat")
    ]
    preserves = [ref.invariant("receipt_before_penalty"), ref.invariant("commit_before_send")]
}

ael.State(ref.component("table"), "presence") {
    title = "接続世代と切断期限"
    statement = "卓は現世代の接続、各席の切断時刻、双方不在の開始時刻を休眠をまたいで保持する。"
    description = "対戦継続中に限る。ended は切断による終了を表す。別の事由で先に終了したら切断期限を失効させる。"
    form = "model"
    persistence = "disk"
    access = "owner_only"
    concurrency = "single_owner"
    phases = ["online", "one_missing", "both_missing", "ended"]
    transitions = [
        ael.Transition { from = "online", to = "one_missing", via = [ref.component("table").operation("presence_changed")], condition = "片側の切断検出" }
        ael.Transition { from = "one_missing", to = "online", via = [ref.component("table").operation("presence_changed")], condition = "期限前の有効な復帰" }
        ael.Transition { from = "one_missing", to = "both_missing", via = [ref.component("table").operation("presence_changed")], condition = "60秒未満に他方も切断。個人の敗北判定を保留" }
        ael.Transition { from = "both_missing", to = "one_missing", via = [ref.component("table").operation("presence_changed")], condition = "10秒未満に一人が復帰。残る席の元の期限を直ちに再評価" }
        ael.Transition { from = "one_missing", to = "ended", via = [ref.component("table").operation("expire")], condition = "単独切断時は元の切断から60秒で敗北" }
        ael.Transition { from = "both_missing", to = "ended", via = [ref.component("table").operation("expire")], condition = "双方不在が連続10秒で無効。戦績加算なし" }
    ]
}

ael.Operation(ref.component("table"), "presence_changed") {
    title = "切断と復帰"
    statement = "有効な接続の変更だけを保存し、本人に既存の判断と期限を引き継ぐ。"
    pre = ["確定済みの対戦終了と到来済みの期限を、復帰や新たな切断より優先する。"]
    reads = [ref.component("table").state("match"), ref.component("table").state("presence")]
    writes = [ref.component("table").state("presence")]
    errors = { replaced = "失効済みの旧接続は操作権を奪えず、切断時計も変更しない。" }
    satisfies = [ref.requirement("t11"), ref.requirement("t17"), ref.requirement("t23")]
}

ael.Operation(ref.component("table"), "expire") {
    title = "論理期限の裁定"
    statement = "到来済みの有効な期限を古い順に扱い、同時なら切断期限を手番より先に判定する。"
    reads = [ref.component("table").state("presence"), ref.component("table").state("match")]
    writes = [ref.component("table").state("presence")]
    calls = [ref.component("table").operation("commit")]
    post = ["アラームの遅延だけでは未提示の次の判断を失効させない。", "保存済み終局を上書きしない。"]
    satisfies = [ref.requirement("t09"), ref.requirement("t11"), ref.requirement("t16"), ref.requirement("t23")]
}

ael.Operation(ref.component("accounts"), "record_result") {
    title = "有効対戦の記録"
    statement = "対戦IDの初回登録と両者の戦績更新を同じトランザクションで行う。"
    pre = ["対戦結果は保存済みで無効試合ではない。"]
    reads = [ref.component("accounts").state("registry")]
    writes = [ref.component("accounts").state("registry")]
    effects = ["io"]
    preserves = [ref.invariant("result_once")]
    errors = { uncertain = "次戦を保留し、同じ対戦IDの反映状況を照合する。" }
    satisfies = [ref.requirement("t20"), ref.requirement("t21")]
}

ael.Flow("recovery") {
    title = "保存後の障害復旧"
    statement = "独立した照合経路で未処理の卓を拾い、確定済みの有効対戦を重複なく反映する。"
    mode = "recovery"
    recovers = [ref.component("table").state("match"), ref.component("accounts").state("registry")]
    steps = [
        "失効・削除と予約IDを照合し、続行不能な未終了卓は無効として解放する。"
        ael.Step(ref.component("accounts").operation("record_result")) { action = "有効な未反映結果だけを同じ対戦IDで再試行する。" }
        "反映確認後に対応する席予約を解放する。"
    ]
    satisfies = [ref.requirement("t20"), ref.requirement("t22")]
    preserves = [ref.invariant("result_once")]
}
