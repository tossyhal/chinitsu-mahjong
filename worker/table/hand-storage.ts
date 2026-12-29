import { BASIC_MS, MAX_RESERVE_MS, nextDeadline } from "./deadlines.ts";
import { countRound, unpresented, type createHandFlow, type Hand, type HandStore } from "./hand.ts";

type Storage = Pick<DurableObjectStorage, "sync" | "transactionSync" | "deleteAll"> & {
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

const FORMAT = 2;
const RULES = "0.11";

// 旧形式で存在したのはデスマッチ初局だけ。精算済みなら山を復元せず結果から移行する。
function upgradeFirstHand(hand: Hand) {
  if (hand.match !== undefined) throw new Error("Unexpected match data");
  hand.match = { mode: "deathmatch", handNumber: 1, wins: { A: 0, B: 0 }, chombos: { A: 0, B: 0 } };
  if (hand.kind !== "settled") return;
  const { result } = hand;
  if (result.progress || result.status === "draw_settled")
    throw new Error("Unexpected progression");
  hand.match = countRound(hand.match, result);
  const loser = result.points.findIndex((p) => p < 0);
  if (loser !== -1) {
    result.progress = { kind: "finished", reason: "bankruptcy", winner: loser === 0 ? 1 : 0 };
    return;
  }
  const dealer = hand.dealer === "A" ? 0 : 1;
  const won = result.phase.outcome;
  const rotate = won.kind === "win" && won.winner !== dealer;
  result.progress = {
    kind: "next",
    dealer: rotate ? (dealer === 0 ? 1 : 0) : dealer,
    handNumber: rotate ? 2 : 1,
    honba: rotate ? 0 : hand.honba + Number(won.kind === "win"),
  };
}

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
    !["deathmatch", "east", "half"].includes(hand.match.mode) ||
    !Number.isSafeInteger(hand.match.handNumber) ||
    hand.match.handNumber < 1 ||
    !Array.isArray(accepted) ||
    accepted.length > version + 4 ||
    !accepted.every(
      (r) =>
        r.matchId === clock.matchId &&
        r.handId === handId &&
        (r.seat === "A" || r.seat === "B") &&
        Number.isSafeInteger(r.version) &&
        r.version >= 0 &&
        (r.version < version ||
          (r.version === version &&
            r.receiptId === lastReceiptId &&
            (hand.kind === "draw_pending"
              ? ["tenpai", "noten"].includes(r.action.type)
              : hand.kind === "settled" &&
                ["nextHand", "offerDraw", "acceptDraw"].includes(r.action.type)))) &&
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
      !Number.isSafeInteger(hand.match.wins[seat]) ||
      hand.match.wins[seat] < 0 ||
      !Number.isSafeInteger(hand.match.chombos[seat]) ||
      hand.match.chombos[seat] < 0 ||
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
      if (end.reason !== "bothMissing" && end.reason !== "serviceFailure") return false;
    } else if (
      (end.kind !== "surrender" && end.kind !== "disconnect") ||
      (end.loser !== "A" && end.loser !== "B")
    )
      return false;
  }
  if (decision !== null) {
    const { pending, phase, deadline, openedAt } = decision;
    const seat = pending[0];
    if (
      clock.handId !== handId ||
      decision.handId !== handId ||
      decision.version !== version ||
      decision.receiptId !== lastReceiptId ||
      lastReceiptId === 0 ||
      !Array.isArray(pending) ||
      (seat !== "A" && seat !== "B") ||
      !Number.isSafeInteger(openedAt) ||
      !Number.isSafeInteger(deadline)
    )
      return false;
    if (phase === "declaration" || phase === "interval") {
      if (
        hand.kind !== (phase === "declaration" ? "draw_pending" : "settled") ||
        (pending.length !== 1 && !(pending.length === 2 && seat === "A" && pending[1] === "B")) ||
        deadline !== openedAt + (phase === "declaration" ? 10_000 : 20_000)
      )
        return false;
      if (
        phase === "interval" &&
        (["A", "B"] as const).some(
          (s) =>
            pending.includes(s) ===
            accepted.some((r) => r.seat === s && r.action.type === "nextHand"),
        )
      )
        return false;
    } else if (
      hand.kind !== "playing" ||
      pending.length !== 1 ||
      deadline !== openedAt + BASIC_MS + clock.reserveMs[seat]
    )
      return false;
  }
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
    case "settled": {
      const progress = hand.result.progress;
      const agreed = accepted.some((r) => r.action.type === "acceptDraw");
      if (
        !progress ||
        hand.settlementId !== handId ||
        !["win_settled", "chombo", "draw_settled"].includes(hand.result.status)
      )
        return false;
      if (
        agreed &&
        (hand.match.mode !== "deathmatch" ||
          progress.kind !== "next" ||
          !accepted.some((r) => r.action.type === "offerDraw"))
      )
        return false;
      if ((progress.kind === "finished" || agreed) !== (clock.result?.kind === "settled"))
        return false;
      if (
        hand.result.points.some((p) => p < 0) !==
        (progress.kind === "finished" && progress.reason === "bankruptcy")
      )
        return false;
      if (progress.kind === "finished") {
        const [a, b] = hand.result.points;
        if (progress.winner !== (a === b ? null : a > b ? 0 : 1)) return false;
        if (progress.reason === "bankruptcy") return true;
        const { mode, handNumber } = hand.match;
        return (
          progress.reason === "scheduled" &&
          ((mode === "east" && handNumber === 2) || (mode === "half" && handNumber === 4)) &&
          hand.result.status !== "chombo" &&
          (hand.result.status !== "draw_settled" ||
            hand.result.phase.outcome.offenders.length === 0)
        );
      }
      return (
        progress.kind === "next" &&
        Number.isSafeInteger(progress.handNumber) &&
        progress.handNumber > 0 &&
        Number.isSafeInteger(progress.honba) &&
        progress.honba >= 0 &&
        (progress.dealer === 0 || progress.dealer === 1)
      );
    }
    case "cancelled":
      return !!clock.result && Array.isArray(hand.points);
    default:
      return false;
  }
}

/** 局間を含めて現局と対戦通算だけを一行に保存する。 */
export function createHandStorage(
  storage: Storage,
  now: () => number = Date.now,
  prepareNotify?: HandStore["prepareOpen"],
) {
  const { sql } = storage;
  // 清掃後に遅着した切断通知や古い予約の照合だけで、空の卓を作り直さない。
  let initialized = false;
  function hasTable() {
    return (initialized ||=
      sql.exec("SELECT 1 FROM sqlite_schema WHERE name = 'current_hand'").toArray().length > 0);
  }

  async function deleteTableData() {
    try {
      await storage.deleteAll();
    } finally {
      initialized = false;
    }
  }

  function load(): Hand | null {
    if (!hasTable()) return null;
    const [row] = sql
      .exec("SELECT format, rules, snapshot FROM current_hand WHERE id = 1")
      .toArray();
    if (!row) return null;
    if (
      (row.format !== FORMAT && row.format !== 1) ||
      row.rules !== RULES ||
      typeof row.snapshot !== "string"
    )
      throw new Error("Unsupported hand snapshot");
    try {
      const hand: Hand = JSON.parse(row.snapshot);
      if (row.format === 1) upgradeFirstHand(hand);
      if (consistent(hand)) return hand;
    } catch {
      // JSON の構文エラーには山や履歴の一部が含まれ得る。
    }
    throw new Error("Invalid hand snapshot");
  }

  function write(hand: Hand) {
    const result = sql.exec(
      `INSERT INTO current_hand (id, format, rules, snapshot) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET format = excluded.format, snapshot = excluded.snapshot
       WHERE format IN (1, excluded.format) AND rules = excluded.rules`,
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
    if (unpresented(hand)) {
      const time = now();
      // 期限を越えた未提示局面は recover の held に任せ、即時発火を繰り返さない。
      if (recovering && at !== undefined && at <= time) return;
      // 未提示中は最短の判断時間を復旧用に予約し、実際の判断期限とは区別する。
      at = Math.min(at ?? Infinity, time + (hand.kind === "draw_pending" ? 10_000 : BASIC_MS));
    }
    if (at === undefined) return;
    const alarm = await storage.getAlarm();
    if (alarm === null || alarm > at) await storage.setAlarm(at);
  }

  async function save(hand: Hand) {
    // SQLite-backed DO では storage 直下の SQL と非同期の Alarm が同じトランザクションに入る。
    await storage.transaction(async () => {
      if (!hasTable())
        sql.exec(`CREATE TABLE current_hand (
          id INTEGER PRIMARY KEY CHECK (id = 1), format INTEGER NOT NULL,
          rules TEXT NOT NULL, snapshot TEXT NOT NULL CHECK (length(CAST(snapshot AS BLOB)) <= 524288)
        )`);
      write(hand);
      await schedule(hand, false);
    });
    initialized = true;
    await storage.sync();
  }

  /** 通常のAlarmは保留を維持する。独立照合時だけ入口で到来済みの期限を再検証する。 */
  async function resume(
    flow: Pick<ReturnType<typeof createHandFlow>, "recover" | "resolveHeld">,
    inspectionAt?: number,
  ) {
    const hand = load();
    if (!hand) return "empty" as const;
    await schedule(hand, true);
    // 直前の sync で失敗した場合も、読み戻せただけでは受付を開かない。
    await storage.sync();
    const status = await flow.recover(hand);
    if (status !== "held" || inspectionAt === undefined) return status;
    // 旧形式の復旧で流局精算が進んだ場合も、直近の保存を元に判断する。
    const saved = load();
    if (!saved) throw new Error("Missing hand during recovery");
    return flow.resolveHeld(saved, inspectionAt);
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

  return { load, save, prepareOpen, resume, deleteTableData };
}
