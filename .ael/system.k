import ael
import ael.ref
import packs.security as security

ael.Component("client") {
    title = "対局画面"
    statement = "SolidJS は席別の表示情報と未確定の選択を扱い、確定した意思だけを送る。"
    consumes = [ref.interface("seat_protocol")]
    forbids = [
        ael.Forbid(ref.component("rules")) { per = [ref.decision("server_authority")] }
        ael.Forbid(ref.component("table")) { reason = "席別プロトコルだけを使い、非公開状態を持つ卓の実装を配布しない。" }
        ael.Forbid(ref.component("accounts")) { reason = "端末に認証・戦績の永続化権限を持たせない。" }
    ]
    satisfies = [ref.requirement("t02"), ref.requirement("t05"), ref.requirement("t14")]
    preserves = [ref.invariant("no_hints")]
}

ael.Component("gateway") {
    title = "入室と認証の窓口"
    statement = "Workers は認証済みの要求を対象の卓に送り、新規参加と既存席への復帰を区別する。"
    uses = [ref.component("accounts"), ref.component("table")]
    forbids = [ael.Forbid(ref.component("rules")) { reason = "卓を経由せずに宣言や得点を判定しない。" }]
}

ael.Component("table") {
    title = "対局の所有者"
    statement = "各卓の Durable Object が操作を直列に裁定し、確定した状態だけを席別に配信する。"
    implements = [ref.interface("seat_protocol")]
    uses = [
        ael.Use(ref.component("rules")) { purpose = "受理した操作から次の局面を計算する。" }
        ael.Use(ref.component("accounts")) { purpose = "着席と戦績を卓間で一意にする。毎手の判定には使わない。" }
    ]
    forbids = [ael.Forbid(ref.component("client")) { reason = "画面の状態・端末時刻に依存しない。" }]
    preserves = [ref.invariant("no_hints"), ref.invariant("receipt_before_penalty"), ref.invariant("commit_before_send")]
}

ael.Component("rules") {
    title = "清一色の裁定"
    statement = "Rust は明示された状態と入力から、ネイティブでも Wasm でも同一の裁定を返す。"
    forbids = [
        ael.Forbid(ref.component("client")) { per = [ref.decision("pure_rules")] }
        ael.Forbid(ref.component("gateway")) { per = [ref.decision("pure_rules")] }
        ael.Forbid(ref.component("table")) { per = [ref.decision("pure_rules")] }
        ael.Forbid(ref.component("accounts")) { per = [ref.decision("pure_rules")] }
    ]
    preserves = [ref.invariant("tiles_and_points")]
}

ael.Component("accounts") {
    title = "本人と戦績"
    statement = "D1 で本人、鍵、席予約と有効な対戦結果を管理し、進行中の牌山は保持しない。"
    forbids = [ael.Forbid(ref.component("table")) { reason = "卓の秘密状態を参照せず、確定結果だけを受け取る。" }]
    preserves = [ref.invariant("result_once")]
}

ael.Interface("seat_protocol") {
    title = "席別の対局通信"
    mechanism = "wire"
    statement = "対戦・局・受付・操作の識別子と局面版を区別し、再送時も本人に許可した情報だけを返す。"
    delivery = "再送あり。席ごとの判断機会は一度だけ確定する。"
    compatibility = "対戦中はルール版を固定し、非互換の接続は宣言として受理しない。"
    preserves = [ref.invariant("no_hints")]
}

ael.State(ref.component("table"), "match") {
    title = "保存済みの卓"
    statement = "席別の世代・受付、期限、牌、点数、精算IDを卓だけが保存し、局末には復元用の山を破棄する。"
    form = "store"
    persistence = "disk"
    access = "owner_only"
    concurrency = "single_owner"
    preserves = [ref.invariant("commit_before_send")]
}

ael.State(ref.component("accounts"), "registry") {
    title = "本人と対戦記録"
    statement = "本人の鍵とセッション世代、予約ID、反映済みの対戦IDと戦績はアカウント層だけが読み書きする。"
    form = "store"
    persistence = "disk"
    access = "owner_only"
    preserves = [ref.invariant("result_once")]
}

security.Label(ref.component("client")) { privilege = "untrusted" }
security.Label(ref.interface("seat_protocol")) { integrity = "untrusted" }
security.Label(ref.component("accounts")) { privilege = "privileged" }
security.Label(ref.component("table").state("match")) { integrity = "validated", confidentiality = "secret" }
security.Label(ref.component("accounts").state("registry")) { integrity = "validated", confidentiality = "secret" }
