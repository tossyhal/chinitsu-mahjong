import { BASIC_MS, MAX_RESERVE_MS, nextDeadline } from "./deadlines.ts";
import type { createHandFlow, Hand, HandStore } from "./hand.ts";

type Storage = Pick<DurableObjectStorage, "sync" | "transactionSync"> & {
  sql: {
    exec(
      query: string,
      ...bindings: (string | number)[]
    ): { rowsWritten: number; toArray(): Record<string, unknown>[] };
  };
  transaction<T>(run: () => Promise<T>): Promise<T>;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
};

const FORMAT = 1;
const RULES = "0.11";

// 休眠復帰時に時計を進める前の照合。局面の再生と操作権の検査は HandFlow が行う。
function consistent(hand: Hand) {
  const { clock, version, handId, accepted } = hand;
  const { connections, decision, lastReceiptId } = clock;
  if (
    !Number.isSafeInteger(version) ||
    version < 0 ||
    (hand.startedAt !== undefined && !Number.isSafeInteger(hand.startedAt)) ||
    typeof handId !== "string" ||
    typeof clock.matchId !== "string" ||
    !Number.isSafeInteger(lastReceiptId) ||
    lastReceiptId < 0 ||
    !Array.isArray(accepted) ||
    accepted.length > version ||
    !accepted.every(
      (r) =>
        r.matchId === clock.matchId &&
        r.handId === handId &&
        (r.seat === "A" || r.seat === "B") &&
        Number.isSafeInteger(r.version) &&
        r.version >= 0 &&
        r.version < version &&
        Number.isSafeInteger(r.receiptId) &&
        r.receiptId > 0 &&
        r.receiptId <= lastReceiptId &&
        typeof r.operationId === "string",
    )
  )
    return false;
  for (const seat of ["A", "B"] as const) {
    const { generation, disconnectedAt } = connections[seat];
    if (
      !Number.isSafeInteger(generation) ||
      generation < 0 ||
      (disconnectedAt !== null && !Number.isSafeInteger(disconnectedAt)) ||
      !Number.isSafeInteger(clock.reserveMs[seat]) ||
      clock.reserveMs[seat] < 0 ||
      clock.reserveMs[seat] > MAX_RESERVE_MS
    )
      return false;
  }
  if (clock.result) {
    const end = clock.result;
    if (decision || !Number.isSafeInteger(end.at) || end.at < hand.startedAt) return false;
    if (end.kind === "settled") {
      if (hand.kind !== "settled") return false;
    } else if (end.kind === "invalid") {
      if (end.reason !== "bothMissing") return false;
    } else if (
      (end.kind !== "surrender" && end.kind !== "disconnect") ||
      (end.loser !== "A" && end.loser !== "B")
    )
      return false;
  }
  const seat = decision?.pending[0];
  if (
    decision !== null &&
    (hand.kind !== "playing" ||
      clock.handId !== handId ||
      decision.handId !== handId ||
      decision.version !== version ||
      decision.receiptId !== lastReceiptId ||
      lastReceiptId === 0 ||
      !Array.isArray(decision.pending) ||
      decision.pending.length !== 1 ||
      (seat !== "A" && seat !== "B") ||
      !Number.isSafeInteger(decision.openedAt) ||
      !Number.isSafeInteger(decision.deadline) ||
      decision.deadline !== decision.openedAt + BASIC_MS + clock.reserveMs[seat])
  )
    return false;
  switch (hand.kind) {
    case "playing":
    case "draw_pending":
      return (
        clock.result === null &&
        (version === 0 || clock.handId === handId) &&
        Array.isArray(hand.tileIds) &&
        Array.isArray(hand.replay.actions) &&
        hand.replay.actions.length === version
      );
    case "settled":
      return (
        hand.settlementId === handId &&
        (hand.result.status === "win_settled" || hand.result.status === "chombo") &&
        // 旧形式では飛びと終了時刻が未記録。復旧判定前に別の敗北を付けない。
        hand.result.points.some((points) => points < 0) === (clock.result?.kind === "settled")
      );
    case "cancelled":
      return !!clock.result && Array.isArray(hand.points);
    default:
      return false;
  }
}

/** 現局専用。卓は入力・Alarm・復旧を直列化し、局間や次局への引き継ぎは別途扱う。 */
export function createHandStorage(
  storage: Storage,
  now: () => number = Date.now,
  prepareNotify?: HandStore["prepareOpen"],
) {
  const { sql } = storage;
  sql.exec(`CREATE TABLE IF NOT EXISTS current_hand (
    id INTEGER PRIMARY KEY CHECK (id = 1), format INTEGER NOT NULL,
    rules TEXT NOT NULL, snapshot TEXT NOT NULL CHECK (length(CAST(snapshot AS BLOB)) <= 524288)
  )`);

  function load(): Hand | null {
    const [row] = sql
      .exec("SELECT format, rules, snapshot FROM current_hand WHERE id = 1")
      .toArray();
    if (!row) return null;
    if (row.format !== FORMAT || row.rules !== RULES || typeof row.snapshot !== "string")
      throw new Error("Unsupported hand snapshot");
    try {
      const hand: Hand = JSON.parse(row.snapshot);
      if (consistent(hand)) return hand;
    } catch {
      // JSON の構文エラーには山や履歴の一部が含まれ得る。
    }
    throw new Error("Invalid hand snapshot");
  }

  function write(hand: Hand) {
    const result = sql.exec(
      `INSERT INTO current_hand (id, format, rules, snapshot) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET snapshot = excluded.snapshot
       WHERE format = excluded.format AND rules = excluded.rules`,
      FORMAT,
      RULES,
      JSON.stringify(hand),
    );
    if (result.rowsWritten !== 1) throw new Error("Hand snapshot not saved");
  }

  async function schedule(hand: Hand, recovering: boolean) {
    let at = nextDeadline(hand.clock)?.at;
    // 終了保存直後からD1の応答確認までに停止しても、同じ対戦IDで反映し直す。
    if (!recovering && hand.clock.result && hand.clock.result.kind !== "invalid")
      at = now() + 20_000;
    if (hand.kind === "playing" && !hand.clock.decision && !hand.clock.result) {
      const time = now();
      // 期限を越えた未提示局面は recover の held に任せ、即時発火を繰り返さない。
      if (recovering && at !== undefined && at <= time) return;
      // 未提示中は最短の判断時間を復旧用に予約し、実際の判断期限とは区別する。
      at = Math.min(at ?? Infinity, time + BASIC_MS);
    }
    if (at === undefined) return;
    const alarm = await storage.getAlarm();
    if (alarm === null || alarm > at) await storage.setAlarm(at);
  }

  async function save(hand: Hand) {
    // SQLite-backed DO では storage 直下の SQL と非同期の Alarm が同じトランザクションに入る。
    await storage.transaction(async () => {
      write(hand);
      await schedule(hand, false);
    });
    await storage.sync();
  }

  /** 起動時・早い Alarm の空振り時に再照合する。held は障害裁定まで保留。 */
  async function resume(flow: Pick<ReturnType<typeof createHandFlow>, "recover">) {
    const hand = load();
    if (!hand) return "empty" as const;
    await schedule(hand, true);
    // 直前の sync で失敗した場合も、読み戻せただけでは受付を開かない。
    await storage.sync();
    return flow.recover(hand);
  }

  const prepareOpen: HandStore["prepareOpen"] = async () => {
    const notify = await prepareNotify?.();
    return (opened) => {
      // 同期 SQL の成功後、await を挟まず通知を渡す。永続化待ちは DO の出力ゲート、
      // 配送の成否は別。送信失敗でも開いた判断を再起算しない。
      storage.transactionSync(() => write(opened));
      notify?.(opened);
    };
  };

  return { load, save, prepareOpen, resume };
}
