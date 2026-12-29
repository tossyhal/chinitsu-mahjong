import ael.ref
import ael.impl

impl.Bind(ref.component("table")) {
    owns = [impl.glob("worker/table/receipts.ts")]
}

impl.Bind(ref.component("table").operation("accept")) {
    code = [impl.symbol("acceptAction", "worker/table/receipts.ts")]
    verified_by = [impl.file("worker/table/receipts.test.ts", "T12・T16・T17：入力、再送と期限・世代の受付境界。")]
    unverified = [impl.Gap { reason = "実卓での認証と状態・操作記録の一括永続化は未試験。" }]
}
