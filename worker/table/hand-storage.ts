import { BASIC_MS, DECLARATION_MS, INTERVAL_MS, nextDeadline, type Seat } from "./deadlines.ts";
import { unpresented, type Hand, type HandStore } from "./hand-model.ts";
import { FORMAT, RULES, readHandSnapshot } from "./hand-snapshot.ts";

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
    return readHandSnapshot(row);
  }

  function write(hand: Hand) {
    const end = hand.clock.result;
    if (
      end &&
      (!Number.isSafeInteger(end.at) || (hand.startedAt !== undefined && end.at < hand.startedAt))
    )
      throw new Error("Invalid hand result time");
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
      at = Math.min(
        at ?? Infinity,
        time +
          (hand.kind === "draw_pending"
            ? DECLARATION_MS
            : hand.kind === "settled"
              ? INTERVAL_MS
              : BASIC_MS),
      );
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

  function confirmResume(hand: Hand, seat: Seat, generation: number, send: () => void) {
    const connection = hand.clock.connections[seat];
    if (
      hand.clock.result ||
      unpresented(hand) ||
      connection.generation !== generation ||
      connection.disconnectedAt !== null ||
      !connection.resumePending
    )
      throw new Error("Invalid resume confirmation");
    const confirmed = { ...connection };
    delete confirmed.resumePending;
    const next = {
      ...hand,
      clock: { ...hand.clock, connections: { ...hand.clock.connections, [seat]: confirmed } },
    };
    storage.transactionSync(() => {
      write(next);
      send();
    });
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

  return {
    load,
    save,
    confirmResume,
    prepareOpen,
    schedule,
    sync: () => storage.sync(),
    deleteTableData,
  };
}
