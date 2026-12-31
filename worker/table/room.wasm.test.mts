import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { Replay, RoundState } from "../../engine-wasm/src/bridge.ts";
import { migrate, sqlite } from "../../tests/account-fixtures.ts";
import { admitResume as admitReceipt } from "../accounts/resume-receipts.ts";
import { adjudicate, createClock, type Seat } from "./deadlines.ts";
import type { Hand } from "./hand.ts";

const engineKey = Symbol.for("chinitsu.test.room-engine");
const sources: Record<string, string> = {
  "test:cloudflare":
    "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
  "test:wasm": "export default null;",
  "test:engine":
    "export function createRoundEngine() { return globalThis[Symbol.for('chinitsu.test.room-engine')](); }",
};
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") return { url: "test:cloudflare", shortCircuit: true };
    if (specifier.endsWith("chinitsu_engine_wasm.wasm"))
      return { url: "test:wasm", shortCircuit: true };
    if (specifier.endsWith("/engine-wasm/src/bridge.ts"))
      return { url: "test:engine", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url in sources) return { format: "module", source: sources[url], shortCircuit: true };
    return nextLoad(url, context);
  },
});

const order = Array.from({ length: 36 }, (_, i) => i);
const player = { river: [], melds: [], riichi: null };
const initial: RoundState = {
  status: "ongoing",
  inventory_valid: true,
  phase: { kind: "discard", seat: 0, forbidden: Array(9).fill(false) },
  players: [
    { ...player, concealed: order.slice(0, 13), drawn: 26 },
    { ...player, concealed: order.slice(13, 26), drawn: null },
  ],
  points: [100_000, 100_000],
  deposits: 0,
  wall_remaining: 9,
};
const afterDiscard: RoundState = {
  ...initial,
  phase: { kind: "response", discarder: 0, tile: 1, riichi_pending: false },
};
const calls: Replay[] = [];
let engines = 0;
let finalizations = 0;
let failFirstReplay = false;
let finishOnReplay = false;
const createEngine = () => {
  engines++;
  return {
    run(replay: Replay) {
      calls.push(structuredClone(replay));
      if (failFirstReplay && calls.length === 1) throw new Error("synthetic replay failure");
      if (finishOnReplay && replay.actions.length) {
        const settled: RoundState = {
          ...initial,
          status: "chombo",
          points: [244_000, -44_000],
          phase: {
            kind: "ended",
            outcome: { kind: "chombo", offender: 1, reason: "invalid_tsumo", payment: 32_000 },
          },
          progress: { kind: "finished", reason: "bankruptcy", winner: 0 },
        };
        return settled;
      }
      return replay.actions.length ? afterDiscard : initial;
    },
    finalize(points: [number, number]) {
      finalizations++;
      if (failFirstReplay) throw new Error("unexpected settlement");
      return { points, bankrupt: null };
    },
  };
};
Reflect.set(globalThis, engineKey, createEngine);
const { GameTable } = await import(new URL("./room.ts", import.meta.url).href);
hooks.deregister();

function fixture(t: TestContext, beta: boolean | "restricted" = false) {
  calls.length = 0;
  engines = 0;
  finalizations = 0;
  failFirstReplay = false;
  finishOnReplay = false;
  Reflect.set(globalThis, engineKey, createEngine);
  const nativeResponse = globalThis.Response;
  const nativeDateNow = Date.now;
  const originalPair = Reflect.getOwnPropertyDescriptor(globalThis, "WebSocketPair");
  globalThis.Response = class extends nativeResponse {
    constructor(body: BodyInit | null = null, init: ResponseInit = {}) {
      super(body, init.status === 101 ? { ...init, status: 200 } : init);
    }
  };
  class Socket {
    readyState = 1;
    link?: object | null;
    registered = false;
    accepted = false;
    closed?: { code?: number; reason?: string };
    messages: string[] = [];
    accept() {
      this.accepted = true;
    }
    send(message: string) {
      if (queuedMessages) events.push("snapshot queued");
      if (faults.sendError) {
        if (faults.blockWritesAfterFailure) faults.allWrites = true;
        throw Error("synthetic send failure");
      }
      if (queuedMessages) queuedMessages.push({ socket: this, message });
      else this.messages.push(message);
    }
    close(code?: number, reason?: string) {
      this.closed = { code, reason };
      this.readyState = 3;
    }
    serializeAttachment(link: object) {
      if (this.registered && faults.attachmentError) {
        if (faults.blockWritesAfterFailure) faults.allWrites = true;
        throw Error("synthetic attachment failure");
      }
      this.link = structuredClone(link);
    }
    deserializeAttachment() {
      return this.link == null ? this.link! : structuredClone(this.link);
    }
  }
  let offeredSocket: Socket | undefined;
  Reflect.set(
    globalThis,
    "WebSocketPair",
    class {
      0 = new Socket();
      1 = new Socket();
      constructor() {
        offeredSocket = this[1];
      }
    },
  );
  let now = 60_100;
  Date.now = () => now;
  t.after(() => {
    globalThis.Response = nativeResponse;
    Date.now = nativeDateNow;
    if (originalPair) Reflect.defineProperty(globalThis, "WebSocketPair", originalPair);
    else Reflect.deleteProperty(globalThis, "WebSocketPair");
    Reflect.deleteProperty(globalThis, engineKey);
  });

  const offered = adjudicate(createClock("match", { A: 1, B: 1 }), 100, {
    type: "offer",
    matchId: "match",
    handId: "hand",
    receiptId: 1,
    version: 0,
    phase: "discard",
    seat: "A",
  });
  const hand: Hand = {
    kind: "playing",
    handId: "hand",
    startedAt: 100,
    version: 0,
    clock: offered.clock,
    match: { mode: "deathmatch", handNumber: 1, wins: { A: 0, B: 0 }, chombos: { A: 0, B: 0 } },
    accepted: [],
    replay: { order, dealer: 0, points: [100_000, 100_000], deposits: 0, honba: 0, actions: [] },
    tileIds: order.map((i) => i.toString(16).padStart(32, "0")),
  };
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(
    "CREATE TABLE current_hand (id INTEGER PRIMARY KEY, format INTEGER, rules TEXT, snapshot TEXT)",
  );
  db.prepare("INSERT INTO current_hand VALUES (1, 2, '0.11', ?)").run(JSON.stringify(hand));
  const member = { playerId: "player", reservationId: "reservation", nickname: "A" };
  const room = {
    lobby: {
      roomId: "room",
      status: "starting",
      expiresAt: 0,
      revision: 0,
      ready: { A: true, B: true },
      members: {
        A: member,
        B: { playerId: "other", reservationId: "other-reservation", nickname: "B" },
      },
    },
    generations: { A: 1, B: 1 },
  };
  const faults = {
    transactions: new Set<number>(),
    syncs: new Set<number>(),
    loadAfterTransaction: false,
    loadFailed: false,
    inactive: false,
    allWrites: false,
    receiptError: false,
    loseReceiptResponse: false,
    gateError: false,
    loseGateResponse: false,
    fenceError: false,
    loseFenceResponse: false,
    decisiveReadError: false,
    afterDecisiveRead: null as (() => Promise<void>) | null,
    afterFence: null as (() => Promise<void>) | null,
    receiptStatements: 0,
    absenceReads: 0,
    absenceWrites: 0,
    absenceReadError: false,
    absenceWriteError: false,
    loseAbsenceResponse: false,
    acceptError: false,
    attachmentError: false,
    includeClosed: false,
    sendError: false,
    sqlError: false,
    outputGateError: false,
    syncTransactions: new Set<number>(),
    blockWritesAfterFailure: false,
    blockWritesAfterSyncLoss: false,
    afterSync: null as (() => void) | null,
    cleanupAllowed: false,
    resultError: false,
    resultWrites: 0,
    kvError: false,
    sqlReadError: null as "first" | "hand" | null,
  };
  const events: string[] = [];
  let transactions = 0;
  let syncTransactions = 0;
  let queuedMessages: { socket: Socket; message: string }[] | null = null;
  let syncs = 0;
  let failLoad = false;
  let roomExists = true;
  const storage = {
    kv: {
      get: () => {
        events.push("kv");
        if (faults.kvError) throw Error("synthetic room read failure");
        return roomExists ? room : undefined;
      },
    },
    sql: {
      exec(query: string, ...bindings: (string | number)[]) {
        events.push("sql");
        if (
          (faults.sqlReadError === "first" && query.startsWith("SELECT")) ||
          (faults.sqlReadError === "hand" && query.startsWith("SELECT format, rules, snapshot"))
        )
          throw Error("synthetic SQL read failure");
        if (failLoad && query.startsWith("SELECT format, rules, snapshot")) {
          failLoad = false;
          faults.loadFailed = true;
          throw new Error("synthetic load failure");
        }
        if (queuedMessages && faults.sqlError && query.startsWith("INSERT INTO current_hand")) {
          if (faults.blockWritesAfterFailure) faults.allWrites = true;
          throw Error("synthetic SQL failure");
        }
        const statement = db.prepare(query);
        if (statement.columns().length) {
          const rows = statement.all(...bindings);
          return { rowsWritten: 0, toArray: () => rows };
        }
        const { changes } = statement.run(...bindings);
        return { rowsWritten: Number(changes), toArray: () => [] };
      },
    },
    sync: async () => {
      events.push("sync");
      if (faults.syncs.has(++syncs)) {
        if (faults.blockWritesAfterSyncLoss) faults.allWrites = true;
        throw new Error("synthetic sync response loss");
      }
      const afterSync = faults.afterSync;
      faults.afterSync = null;
      afterSync?.();
    },
    transaction: async <T,>(run: () => Promise<T>) => {
      events.push("transaction");
      if (faults.transactions.has(++transactions) || faults.allWrites) {
        failLoad = faults.loadAfterTransaction;
        throw new Error("synthetic transaction failure");
      }
      db.exec("BEGIN");
      try {
        const result = await run();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    transactionSync: <T,>(run: () => T) => {
      db.exec("BEGIN");
      queuedMessages = [];
      try {
        if (faults.syncTransactions.has(++syncTransactions) || faults.allWrites) {
          if (faults.blockWritesAfterFailure) faults.allWrites = true;
          throw Error("synthetic synchronous transaction failure");
        }
        const result = run();
        if (faults.outputGateError) {
          if (faults.blockWritesAfterFailure) faults.allWrites = true;
          throw Error("synthetic output gate failure");
        }
        db.exec("COMMIT");
        events.push("synchronous transaction committed");
        for (const { socket, message } of queuedMessages) socket.messages.push(message);
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      } finally {
        queuedMessages = null;
      }
    },
    deleteAll: async () => {
      if (!faults.cleanupAllowed) throw new Error("synthetic cleanup failure");
      db.exec("DROP TABLE current_hand");
      roomExists = false;
      events.push("cleanup complete");
    },
    getAlarm: async () => {
      events.push("getAlarm");
      return null;
    },
    setAlarm: async () => {
      events.push("setAlarm");
    },
  };
  const sockets: { seat: Seat; socket: Socket }[] = [];
  const ctx = {
    storage,
    getWebSockets: (seat?: Seat) =>
      sockets
        .filter(
          (item) =>
            (!seat || item.seat === seat) && (faults.includeClosed || item.socket.readyState === 1),
        )
        .map((item) => item.socket),
    acceptWebSocket: (socket: Socket, [seat]: [Seat]) => {
      socket.registered = true;
      sockets.push({ seat, socket });
      if (faults.acceptError) {
        if (faults.blockWritesAfterFailure) faults.allWrites = true;
        throw Error("synthetic accept failure");
      }
    },
    blockConcurrencyWhile: <T,>(run: () => Promise<T>) => run(),
  };
  const accountDb = beta ? new DatabaseSync(":memory:") : null;
  if (accountDb) {
    t.after(() => accountDb.close());
    migrate(accountDb, 27);
    accountDb.exec(`
      UPDATE usage_guard SET checked_at = unixepoch(), status = 'ok';
      UPDATE usage_guard SET stopped = 0;
      INSERT INTO players (player_id, nickname, session_generation)
        VALUES ('player', 'A', 1), ('other', 'B', 1);
      INSERT INTO sessions (session_id, player_id, generation, expires_at, token_hash)
        VALUES ('session-A', 'player', 1, 200000, X'01'), ('session-B', 'other', 1, 200000, X'02');
      INSERT INTO player_stats (player_id) VALUES ('player'), ('other');
      INSERT INTO seat_reservations (player_id, reservation_id, room_id, seat, expires_at, confirmed, token_hash, code)
        VALUES ('player', 'reservation', 'room', 'A', 200000, 1, X'03', '000000'),
               ('other', 'other-reservation', 'room', 'B', 200000, 1, NULL, NULL);
    `);
  }
  const fakeDb = {
    prepare: (sql: string) => ({
      bind: (...values: unknown[]) => ({
        first: async () => {
          if (faults.inactive) return null;
          if (sql.includes("FROM seat_reservations WHERE player_id = ?")) {
            const seat = values[0] === room.lobby.members.A.playerId ? "A" : "B";
            return {
              ...room.lobby.members[seat],
              seat,
              roomId: room.lobby.roomId,
              confirmed: 1,
              expiresAt: 200_000,
              mode: "deathmatch",
            };
          }
          return {};
        },
      }),
    }),
  };
  const realDb = accountDb && sqlite(accountDb);
  const receiptDb = realDb && {
    prepare(sql: string) {
      const statement = realDb.prepare(sql);
      const receipt = sql.includes("resume_receipts");
      const gate = receipt && sql.includes("FROM sessions s JOIN players");
      const fence = receipt && !gate && /\b(?:INSERT|UPDATE)\b/i.test(sql);
      const read = receipt && !gate && !fence;
      const absenceWrite = sql.includes("INSERT INTO absence_observations");
      const absenceRead = !absenceWrite && sql.includes("absence_observations");
      if (receipt) faults.receiptStatements++;
      if (absenceWrite) faults.absenceWrites++;
      if (absenceRead) faults.absenceReads++;
      return {
        bind(...values: Parameters<ReturnType<typeof realDb.prepare>["bind"]>) {
          const bound = statement.bind(...values);
          return {
            ...bound,
            async all() {
              if (sql.includes("INSERT INTO match_results_scored")) {
                faults.resultWrites++;
                if (faults.resultError) throw Error("synthetic result failure");
              }
              if (absenceRead && faults.absenceReadError) throw Error("absence unavailable");
              return bound.all();
            },
            async first<T>() {
              if (absenceWrite && faults.absenceWriteError) throw Error("absence unavailable");
              if (
                (receipt && faults.receiptError) ||
                (gate && faults.gateError) ||
                (fence && faults.fenceError) ||
                (read && faults.decisiveReadError)
              )
                throw Error("receipt unavailable");
              const row = await bound.first<T>();
              if (absenceWrite && faults.loseAbsenceResponse) throw Error("absence response lost");
              if (read && faults.afterDecisiveRead) {
                const afterRead = faults.afterDecisiveRead;
                faults.afterDecisiveRead = null;
                await afterRead();
              }
              if (fence && faults.afterFence) {
                const afterFence = faults.afterFence;
                faults.afterFence = null;
                await afterFence();
              }
              if (
                (receipt && faults.loseReceiptResponse) ||
                (gate && faults.loseGateResponse) ||
                (fence && faults.loseFenceResponse)
              )
                throw Error("receipt response lost");
              return row;
            },
          };
        },
      };
    },
  };
  const env = {
    DB: receiptDb ?? fakeDb,
    ...(beta ? { CHINITSU_BETA: beta === "restricted" ? "restricted" : "public" } : {}),
  };
  const table = new GameTable(ctx, env);
  function request(seat: Seat, previous: number | null = 1, overrides = {}) {
    return new Request("https://table.invalid/socket", {
      headers: {
        Upgrade: "websocket",
        "X-Table-Access": JSON.stringify({
          seat,
          playerId: room.lobby.members[seat].playerId,
          reservationId: room.lobby.members[seat].reservationId,
          sessionId: `session-${seat}`,
          sessionGeneration: 1,
          expiresAt: 200_000,
          previous,
          ...overrides,
        }),
      },
    });
  }
  function saved() {
    const row = db.prepare("SELECT snapshot FROM current_hand WHERE id = 1").get()!;
    return JSON.parse(row.snapshot as string) as Hand;
  }
  function saveHand(value: Hand) {
    db.prepare("UPDATE current_hand SET snapshot = ? WHERE id = 1").run(JSON.stringify(value));
  }
  function socket(seat: Seat, expiresAt = 200_000) {
    const ws = new Socket();
    ws.serializeAttachment({
      seat,
      playerId: room.lobby.members[seat].playerId,
      reservationId: room.lobby.members[seat].reservationId,
      sessionId: `session-${seat}`,
      sessionGeneration: 1,
      expiresAt,
      generation: 1,
      windowAt: 0,
      count: 0,
    });
    sockets.push({ seat, socket: ws });
    return ws;
  }
  return {
    hand,
    table,
    recreate: () => new GameTable(ctx, env),
    request,
    recover: (seat: Seat) =>
      new Request("https://table.invalid/recover", {
        method: "POST",
        body: JSON.stringify({ ...room.lobby.members[seat], roomId: room.lobby.roomId }),
      }),
    saved,
    saveHand,
    socket,
    faults,
    accountDb,
    member: (seat: Seat) => room.lobby.members[seat],
    pendingLogin: () => Reflect.set(room, "login", {}),
    latestSocket: (seat: Seat) => sockets.filter((item) => item.seat === seat).at(-1)?.socket,
    offeredSocket: () => offeredSocket,
    advance: (at: number) => (now = at),
    transactionCount: () => transactions,
    events,
  };
}

test("T11/T16/T22: a fence outage during an action presentation resumes the original loss", async (t) => {
  for (const loser of ["A", "B"] as const) {
    for (const source of ["alarm", "close"] as const) {
      await t.test(`${loser}, ${source}`, async (t) => {
        const f = fixture(t, true);
        const peer = loser === "A" ? "B" : "A";
        f.hand.clock.connections[loser].disconnectedAt = 200;
        f.saveHand(f.hand);
        const ws = f.socket(peer);
        f.advance(source === "alarm" ? 60_100 : 60_200);
        if (source === "alarm") f.faults.afterSync = () => f.advance(60_201);
        else ws.close();
        f.faults.fenceError = true;
        await assert.rejects(
          source === "alarm" ? f.table.alarm() : f.table.webSocketClose(ws),
          /receipt unavailable/,
        );
        assert.equal(f.saved().clock.result, null);
        assert.ok(f.saved().pendingPresence);
        assert.equal(finalizations, 0);
        f.faults.fenceError = false;
        f.advance(60_201);
        await assert.rejects(f.recreate().alarm(), /synthetic cleanup failure/);
        assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser, at: 60_200 });
        assert.equal(finalizations, 1);
        assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 1);
      });
    }
  }
});

test("T11/T16/T22: a held presentation rechecks protected receipts after a lost fence response", async (t) => {
  for (const loser of ["A", "B"] as const) {
    for (const source of ["alarm", "close"] as const) {
      await t.test(`${loser}, ${source}`, async (t) => {
        const f = fixture(t, true);
        const peer = loser === "A" ? "B" : "A";
        f.hand.clock.connections[loser].disconnectedAt = 200;
        f.saveHand(f.hand);
        assert.equal(
          await admitReceipt(sqlite(f.accountDb!), {
            playerId: loser === "A" ? "player" : "other",
            reservationId: loser === "A" ? "reservation" : "other-reservation",
            roomId: "room",
            seat: loser,
            matchId: "match",
            generation: 1,
            sessionId: `session-${loser}`,
            sessionGeneration: 1,
            disconnectedAt: 200,
            receivedAt: 59_000,
          }),
          true,
        );
        const ws = f.socket(peer);
        f.advance(source === "alarm" ? 60_100 : 60_200);
        if (source === "alarm") f.faults.afterSync = () => f.advance(60_201);
        else ws.close();
        f.faults.loseFenceResponse = true;
        await assert.rejects(
          source === "alarm" ? f.table.alarm() : f.table.webSocketClose(ws),
          /receipt response lost/,
        );
        assert.equal(f.saved().clock.result, null);
        assert.ok(f.saved().pendingPresence);
        f.faults.loseFenceResponse = false;
        f.advance(60_201);
        await assert.rejects(f.recreate().alarm(), /synthetic cleanup failure/);
        assert.deepEqual(f.saved().clock.result, {
          kind: "invalid",
          reason: "serviceFailure",
          at: 60_200,
        });
        assert.equal(finalizations, 0);
        assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 0);
      });
    }
  }
});

test("T11/T22: an unpresented hand without a proven loss remains a service failure", async (t) => {
  const f = fixture(t, true);
  f.hand.clock.connections.A.disconnectedAt = 200;
  f.hand.clock.decision = null;
  f.saveHand(f.hand);
  f.socket("B");
  f.advance(60_201);
  assert.equal((await f.table.fetch(f.recover("B"))).status, 503);
  assert.deepEqual(f.saved().clock.result, {
    kind: "invalid",
    reason: "serviceFailure",
    at: 60_200,
  });
  assert.equal(finalizations, 0);
});

test("T11/T23: failed unconfirmed resumes retain the original both-missing deadline", async (t) => {
  for (const seat of ["A", "B"] as const) {
    for (const failure of [
      "sync",
      "accept",
      "attachment",
      "transaction",
      "sql",
      "send",
      "gate",
    ] as const) {
      for (const block of [false, true]) {
        for (const notification of ["none", "close", "error"] as const) {
          await t.test(`${seat}, ${failure}, block ${block}, ${notification}`, async (t) => {
            const f = fixture(t, true);
            const peer = seat === "A" ? "B" : "A";
            f.hand.clock.connections.A.disconnectedAt = 100;
            f.hand.clock.connections.B.disconnectedAt = 100;
            f.saveHand(f.hand);
            f.advance(10_099);
            f.faults.blockWritesAfterFailure = block;
            f.faults.blockWritesAfterSyncLoss = block;
            if (failure === "sync") f.faults.syncs.add(1);
            if (failure === "accept") f.faults.acceptError = true;
            if (failure === "attachment") f.faults.attachmentError = true;
            if (failure === "transaction") f.faults.syncTransactions.add(1);
            if (failure === "sql") f.faults.sqlError = true;
            if (failure === "send") f.faults.sendError = true;
            if (failure === "gate") f.faults.outputGateError = true;
            assert.equal((await f.table.fetch(f.request(seat))).status, 503);
            assert.equal(f.saved().clock.result, null);
            const attempted = f.latestSocket(seat);
            if (attempted && notification !== "none") {
              const close =
                notification === "close"
                  ? f.recreate().webSocketClose(attempted)
                  : f.recreate().webSocketError(attempted);
              if (block && attempted.link) await assert.rejects(close);
              else {
                const before = f.saved();
                const receipts = f.faults.receiptStatements;
                await close;
                if (!attempted.link) {
                  assert.deepEqual(f.saved(), before);
                  assert.equal(f.faults.receiptStatements, receipts);
                }
              }
            }
            assert.equal(f.saved().clock.result, null);
            f.faults.allWrites = false;
            f.faults.acceptError = false;
            f.faults.attachmentError = false;
            f.faults.sqlError = false;
            f.faults.sendError = false;
            f.faults.outputGateError = false;
            f.advance(10_100);
            await f.recreate().fetch(f.request(peer));
            assert.deepEqual(f.saved().clock.result, {
              kind: "invalid",
              reason: "bothMissing",
              at: 10_100,
            });
            assert.equal(finalizations, 0);
            assert.equal(
              f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n,
              0,
            );
          });
        }
      }
    }
  }
});

test("T11/T23: an unconfirmed resume remains absent until a genuine peer return", async (t) => {
  for (const seat of ["A", "B"] as const) {
    await t.test(seat, async (t) => {
      const f = fixture(t, true);
      const peer = seat === "A" ? "B" : "A";
      f.hand.clock.connections.A.disconnectedAt = 100;
      f.hand.clock.connections.B.disconnectedAt = 100;
      f.saveHand(f.hand);
      f.advance(10_098);
      f.faults.sendError = true;
      f.faults.blockWritesAfterFailure = true;
      assert.equal((await f.table.fetch(f.request(seat))).status, 503);
      const failedSocket = f.latestSocket(seat)!;
      f.advance(10_099);
      const attempts = f.faults.receiptStatements;
      assert.equal((await f.recreate().fetch(f.request(peer))).status, 503);
      assert.equal(f.faults.receiptStatements, attempts);
      assert.equal(f.saved().clock.result, null);
      await assert.rejects(f.recreate().webSocketClose(failedSocket));
      f.faults.allWrites = false;
      f.faults.sendError = false;
      assert.equal((await f.recreate().fetch(f.request(seat, 1))).status, 200);
      assert.equal(f.saved().clock.connections[seat].generation, 2);
      assert.equal(f.saved().clock.connections[seat].disconnectedAt, 100);
      assert.equal(f.saved().clock.connections[seat].failedResume, true);
      assert.equal((await f.recreate().fetch(f.request(peer))).status, 200);
      assert.equal(f.saved().clock.connections[peer].generation, 2);
      assert.equal(f.saved().clock.connections[peer].disconnectedAt, null);
      f.advance(10_100);
      assert.equal((await f.recreate().fetch(f.request(seat, 2))).status, 200);
      assert.equal(f.saved().clock.connections[seat].generation, 3);
      assert.equal(f.saved().clock.connections[seat].disconnectedAt, null);
      assert.equal(f.saved().clock.result, null);
    });
  }
});

test("T11/T23: a lost restore sync does not restart the both-missing clock", async (t) => {
  for (const seat of ["A", "B"] as const) {
    await t.test(seat, async (t) => {
      const f = fixture(t, true);
      const peer = seat === "A" ? "B" : "A";
      f.hand.clock.connections.A.disconnectedAt = 100;
      f.hand.clock.connections.B.disconnectedAt = 100;
      f.saveHand(f.hand);
      f.advance(10_099);
      f.faults.sendError = true;
      f.faults.blockWritesAfterFailure = true;
      assert.equal((await f.table.fetch(f.request(seat))).status, 503);
      f.faults.allWrites = false;
      f.faults.sendError = false;
      f.faults.syncs.add(2);
      const receipts = f.faults.receiptStatements;
      assert.equal((await f.recreate().fetch(f.request(peer))).status, 503);
      assert.equal(f.faults.receiptStatements, receipts);
      assert.deepEqual(f.saved().clock.connections[seat], {
        generation: 2,
        disconnectedAt: 100,
        failedResume: true,
      });
      f.advance(10_100);
      await f.recreate().fetch(f.request(peer));
      assert.deepEqual(f.saved().clock.result, {
        kind: "invalid",
        reason: "bothMissing",
        at: 10_100,
      });
      assert.equal(finalizations, 0);
    });
  }
});

test("T11/T23: a confirmed resume and later close start a new both-missing interval", async (t) => {
  for (const seat of ["A", "B"] as const) {
    await t.test(seat, async (t) => {
      const f = fixture(t, true);
      f.hand.clock.connections.A.disconnectedAt = 100;
      f.hand.clock.connections.B.disconnectedAt = 100;
      f.saveHand(f.hand);
      f.advance(500);
      assert.equal((await f.table.fetch(f.request(seat))).status, 200);
      const ws = f.latestSocket(seat)!;
      assert.deepEqual(f.saved().clock.connections[seat], { generation: 2, disconnectedAt: null });
      f.advance(600);
      ws.close();
      await f.table.webSocketClose(ws);
      assert.deepEqual(f.saved().clock.connections[seat], { generation: 2, disconnectedAt: 600 });
      f.advance(10_100);
      await f.recreate().alarm();
      assert.equal(f.saved().clock.result, null);
      f.advance(10_600);
      await assert.rejects(f.recreate().alarm(), /synthetic cleanup failure/);
      assert.deepEqual(f.saved().clock.result, {
        kind: "invalid",
        reason: "bothMissing",
        at: 10_600,
      });
      assert.equal(finalizations, 0);
    });
  }
});

test("T11/T16/T23: a pending resume cannot defeat its peer while opening the next decision", async (t) => {
  for (const loser of ["A", "B"] as const) {
    await t.test(loser, async (t) => {
      const f = fixture(t, true);
      const returning = loser === "A" ? "B" : "A";
      f.hand.clock.connections[loser].disconnectedAt = 100;
      f.hand.clock.connections[returning].disconnectedAt = 55_100;
      f.hand.clock.reserveMs = { ...f.hand.clock.reserveMs, A: 0 };
      f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 38_000, deadline: 58_000 };
      f.saveHand(f.hand);
      f.advance(59_000);
      f.faults.afterSync = () => f.advance(60_201);
      const response = await f.table.fetch(f.request(returning));
      assert.equal(response.status, 503);
      assert.equal(f.saved().clock.result, null, JSON.stringify(f.saved().clock));
      assert.equal(f.saved().clock.connections[returning].generation, 1);
      assert.equal(f.saved().clock.connections[returning].disconnectedAt, 55_100);
      assert.equal(f.latestSocket(returning), undefined);
      assert.equal(finalizations, 0);
      await f.recreate().fetch(f.request(returning));
      assert.deepEqual(f.saved().clock.result, {
        kind: "invalid",
        reason: "serviceFailure",
        at: 60_201,
      });
      assert.equal(finalizations, 0);
    });
  }
});

test("T11/T23: an unconfirmed late resume cannot defeat the earlier absent seat", async (t) => {
  for (const loser of ["A", "B"] as const) {
    await t.test(loser, async (t) => {
      const f = fixture(t, true);
      const returning = loser === "A" ? "B" : "A";
      f.hand.clock.connections[loser].disconnectedAt = 100;
      f.hand.clock.connections[returning].disconnectedAt = 55_100;
      f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
      f.saveHand(f.hand);
      f.advance(59_000);
      f.faults.syncs.add(1);
      f.faults.blockWritesAfterSyncLoss = true;
      assert.equal((await f.table.fetch(f.request(returning))).status, 503);
      f.faults.allWrites = false;
      f.advance(66_000);
      await f.recreate().fetch(f.request(returning, 2));
      assert.deepEqual(f.saved().clock.result, {
        kind: "invalid",
        reason: "bothMissing",
        at: 65_100,
      });
      assert.equal(finalizations, 0);
      assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 0);
    });
  }
});

test("T11/T22: non-beta socket reconciliation preserves closing sockets", async (t) => {
  const f = fixture(t);
  const closing = f.socket("A");
  f.socket("B");
  closing.readyState = 2;
  f.faults.includeClosed = true;
  f.advance(200);
  await f.table.alarm();
  assert.deepEqual(f.saved().clock.connections, f.hand.clock.connections);
});

test("T11/T22: non-beta handlers reconcile the room before reading the hand", async (t) => {
  for (const source of ["message", "close", "alarm"] as const) {
    await t.test(source, async (t) => {
      const f = fixture(t);
      const ws = f.socket("A");
      f.socket("B");
      f.advance(200);
      f.events.length = 0;
      if (source === "message") await f.table.webSocketMessage(ws, "{}");
      else if (source === "close") {
        ws.close();
        await f.table.webSocketClose(ws);
      } else await f.table.alarm();
      assert.ok(f.events.indexOf("kv") < f.events.indexOf("sql"), f.events.join(","));
    });
  }
});

test("T11/T22: a non-beta room read failure keeps its original handler semantics", async (t) => {
  const f = fixture(t);
  const ws = f.socket("A");
  f.advance(200);
  f.faults.kvError = true;
  await f.table.webSocketMessage(ws, "{}");
  assert.equal(JSON.parse(ws.messages.at(-1)!).type, "rejected");
  await assert.rejects(f.table.webSocketClose(ws), /synthetic room read failure/);
  await assert.rejects(f.table.alarm(), /synthetic room read failure/);
});

test("T11/T22: completed prior presence does not rebuild a cleaned table", async (t) => {
  for (const route of ["socket", "refresh", "recover"] as const) {
    await t.test(route, async (t) => {
      const f = fixture(t, true);
      f.hand.clock.connections.A.disconnectedAt = 100;
      f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
      f.saveHand(f.hand);
      f.socket("B");
      f.advance(60_100);
      f.faults.fenceError = true;
      await assert.rejects(f.table.alarm(), /receipt unavailable/);
      f.faults.fenceError = false;
      f.faults.cleanupAllowed = true;
      const request =
        route === "socket"
          ? f.request("B")
          : route === "recover"
            ? f.recover("B")
            : new Request("https://table.invalid/lobby", {
                method: "POST",
                body: JSON.stringify({
                  type: "refresh",
                  seat: {
                    playerId: "other",
                    reservationId: "other-reservation",
                    roomId: "room",
                    seat: "B",
                    confirmed: true,
                  },
                  nickname: "B",
                }),
              });
      const response = await f.recreate().fetch(request);
      assert.equal(response.status, route === "recover" ? 204 : 409);
      assert.deepEqual(f.events.slice(f.events.lastIndexOf("cleanup complete") + 1), []);
      assert.equal(finalizations, 1);
      assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 1);
    });
  }
});

test("T11/T22: incomplete prior completion returns pending without a second result write", async (t) => {
  const f = fixture(t, true);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
  f.saveHand(f.hand);
  f.socket("B");
  f.advance(60_100);
  f.faults.fenceError = true;
  await assert.rejects(f.table.alarm(), /receipt unavailable/);
  f.faults.fenceError = false;
  f.faults.resultError = true;
  assert.equal((await f.recreate().fetch(f.request("B"))).status, 503);
  assert.equal(f.faults.resultWrites, 1);
  assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser: "A", at: 60_100 });
  assert.equal((await f.recreate().fetch(f.request("B"))).status, 200);
  assert.equal(f.faults.resultWrites, 2);
  assert.ok(
    f.latestSocket("B")!.messages.some((message) => JSON.parse(message).type === "pending"),
  );
  assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 0);
});

test("T11/T22: failed initial socket reconciliation is not retried in the same fetch", async (t) => {
  const { hand, table, request, saved } = fixture(t);
  failFirstReplay = true;
  const response = await table.fetch(request("A"));
  const stored = saved();

  assert.equal(response.status, 503);
  assert.equal(
    calls.length,
    1,
    `replays=${calls.length}, engines=${engines}, repeatedInput=${JSON.stringify(calls[0]) === JSON.stringify(calls[1])}, savedVersion=${stored.version}`,
  );
  assert.deepEqual(stored, hand);
});

test("T11/T22: a failed initial reconciliation protects a valid earlier resume", async (t) => {
  for (const failure of ["transaction", "sync"] as const) {
    await t.test(failure, async (t) => {
      const f = fixture(t);
      f.hand.clock.connections.A.disconnectedAt = 100;
      f.saveHand(f.hand);
      f.advance(59_000);
      if (failure === "transaction") f.faults.transactions.add(1);
      else f.faults.syncs.add(2);

      assert.equal((await f.table.fetch(f.request("A"))).status, 503);
      const afterFailure = f.saved();
      assert.deepEqual(afterFailure.clock.connections.A, {
        generation: 1,
        disconnectedAt: 100,
        failedResume: true,
      });
      assert.equal(
        afterFailure.clock.connections.B.disconnectedAt,
        failure === "sync" ? 59_000 : null,
      );
      assert.equal(f.transactionCount(), 2);
      assert.deepEqual(afterFailure.clock.decision, f.hand.clock.decision);
      assert.equal(afterFailure.version, f.hand.version);

      f.advance(59_500);
      assert.equal((await f.table.fetch(f.request("B"))).status, 200);
      const resumed = f.saved();
      assert.deepEqual(resumed.clock.connections.B, { generation: 2, disconnectedAt: null });
      assert.deepEqual(resumed.clock.decision, f.hand.clock.decision);
      assert.equal(resumed.version, f.hand.version);

      f.advance(60_100);
      await f.table.alarm();
      assert.deepEqual(f.saved().clock.result, {
        kind: "invalid",
        reason: "serviceFailure",
        at: 60_100,
      });
    });
  }
});

test("T11/T22: a failed resume uses the reconciled self-disconnect", async (t) => {
  const f = fixture(t);
  f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 59_000, deadline: 119_000 };
  f.saveHand(f.hand);
  f.socket("B");
  f.advance(59_000);
  f.faults.transactions.add(2);

  assert.equal((await f.table.fetch(f.request("A"))).status, 503);
  assert.deepEqual(f.saved().clock.connections.A, {
    generation: 1,
    disconnectedAt: 59_000,
    failedResume: true,
  });
  assert.equal(f.transactionCount(), 3);
  f.advance(119_000);
  await f.table.alarm();
  assert.deepEqual(f.saved().clock.result, {
    kind: "invalid",
    reason: "serviceFailure",
    at: 119_000,
  });
});

test("T11/T22: a first missing socket does not invent an earlier failed resume", async (t) => {
  for (const failure of ["transaction", "sync"] as const) {
    await t.test(failure, async (t) => {
      const f = fixture(t);
      f.advance(59_000);
      if (failure === "transaction") f.faults.transactions.add(1);
      else f.faults.syncs.add(2);
      assert.equal((await f.table.fetch(f.request("A"))).status, 503);
      const saved = f.saved();
      assert.deepEqual(saved.clock.connections.A, {
        generation: 1,
        disconnectedAt: failure === "sync" ? 59_000 : null,
      });
      assert.deepEqual(saved.clock.connections.B, { generation: 1, disconnectedAt: null });
      assert.equal(f.transactionCount(), 1);
    });
  }
});

test("T11/T22: marker and reload failures do not retry the initial reconciliation", async (t) => {
  for (const failure of ["marker", "load"] as const) {
    await t.test(failure, async (t) => {
      const f = fixture(t);
      f.hand.clock.connections.A.disconnectedAt = 100;
      f.saveHand(f.hand);
      f.advance(59_000);
      f.faults.transactions.add(1);
      if (failure === "marker") f.faults.transactions.add(2);
      else f.faults.loadAfterTransaction = true;

      assert.equal((await f.table.fetch(f.request("A"))).status, 503);
      assert.equal(f.transactionCount(), failure === "marker" ? 2 : 1);
      assert.equal(f.faults.loadFailed, failure === "load");
      assert.deepEqual(f.saved(), f.hand);
    });
  }
});

test("T11/T22: a committed generation with a lost sync response is reconciled", async (t) => {
  const f = fixture(t);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.saveHand(f.hand);
  f.socket("B");
  f.advance(59_000);
  f.faults.syncs.add(1);

  assert.equal((await f.table.fetch(f.request("A"))).status, 503);
  const saved = f.saved();
  assert.deepEqual(saved.clock.connections.A, { generation: 2, disconnectedAt: 59_000 });
  assert.deepEqual(saved.clock.connections.B, { generation: 1, disconnectedAt: null });
  assert.deepEqual(saved.clock.decision, f.hand.clock.decision);
  assert.equal(saved.version, f.hand.version);
  assert.equal(f.transactionCount(), 2);
});

test("T11/T22/T23: both-missing deadline still takes priority after a failed resume", async (t) => {
  const f = fixture(t);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.hand.clock.connections.B.disconnectedAt = 58_900;
  f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 10_000, deadline: 70_000 };
  f.saveHand(f.hand);
  f.advance(59_000);
  f.faults.transactions.add(1);

  assert.equal((await f.table.fetch(f.request("A"))).status, 503);
  assert.equal(f.saved().clock.connections.A.failedResume, true);
  f.advance(68_900);
  await f.table.alarm();
  assert.deepEqual(f.saved().clock.result, { kind: "invalid", reason: "bothMissing", at: 68_900 });
});

test("T11/T22: a resume at the already due deadline is not protected", async (t) => {
  const f = fixture(t);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.saveHand(f.hand);
  f.socket("B");
  f.advance(60_100);
  f.faults.syncs.add(1);

  assert.equal((await f.table.fetch(f.request("A"))).status, 503);
  assert.equal(f.saved().clock.connections.A.failedResume, undefined);
  assert.equal(f.transactionCount(), 1);
  assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser: "A", at: 60_100 });
});

test("T11/T22: inactive and replaced requests cannot mark a failed resume", async (t) => {
  const f = fixture(t);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.saveHand(f.hand);
  f.advance(59_000);
  f.faults.inactive = true;
  assert.equal((await f.table.fetch(f.request("A"))).status, 403);
  f.faults.inactive = false;
  assert.equal((await f.table.fetch(f.request("A", 1, { expiresAt: 59_000 }))).status, 403);
  assert.equal((await f.table.fetch(f.request("A", 1, { playerId: "wrong" }))).status, 403);
  assert.equal((await f.table.fetch(f.request("A", 0))).status, 200);
  assert.deepEqual(f.saved(), f.hand);
  assert.equal(f.transactionCount(), 0);
});

test("T11/T22/T23: receipt survives all failed writes and table recreation", async (t) => {
  for (const seat of ["A", "B"] as const) {
    await t.test(seat, async (t) => {
      const f = fixture(t, true);
      const peer = seat === "A" ? "B" : "A";
      f.hand.clock.connections[seat].disconnectedAt = 100;
      f.hand.clock.connections[peer].disconnectedAt = 58_900;
      f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 10_000, deadline: 70_000 };
      f.saveHand(f.hand);
      f.faults.allWrites = true;
      f.advance(59_000);
      assert.equal((await f.table.fetch(f.request(seat))).status, 503);
      assert.deepEqual(f.saved(), f.hand);
      assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM resume_receipts").get()!.n, 1);
      f.faults.allWrites = false;
      f.advance(60_100);
      await f.recreate().fetch(f.request(peer));
      assert.deepEqual(f.saved().clock.result, {
        kind: "invalid",
        reason: "serviceFailure",
        at: 60_100,
      });
      assert.equal(finalizations, 0);
      assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 0);
    });
  }
});

test("T11/T22/T23: receipt survives recovery before the peer close notification", async (t) => {
  for (const seat of ["A", "B"] as const) {
    for (const expiresAt of [59_000, 200_000]) {
      await t.test(`${seat}, peer expiry ${expiresAt}`, async (t) => {
        const f = fixture(t, true);
        const peer = seat === "A" ? "B" : "A";
        f.hand.clock.connections[seat].disconnectedAt = 100;
        f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 10_000, deadline: 70_000 };
        f.saveHand(f.hand);
        const socket = f.socket(peer, expiresAt);
        f.faults.allWrites = true;
        f.advance(59_000);
        assert.equal((await f.table.fetch(f.request(seat))).status, 503);
        assert.deepEqual(f.saved(), f.hand);
        f.faults.allWrites = false;
        socket.close();
        f.advance(59_001);
        assert.equal((await f.recreate().fetch(f.recover(peer))).status, 204);
        assert.equal(f.saved().clock.connections[peer].disconnectedAt, 59_001);
        f.advance(59_010);
        await f.recreate().webSocketClose(socket);
        f.advance(60_100);
        await f.recreate().fetch(f.request(peer));
        assert.deepEqual(f.saved().clock.result, {
          kind: "invalid",
          reason: "serviceFailure",
          at: 60_100,
        });
        assert.equal(finalizations, 0);
        assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 0);
      });
    }
  }
});

test("T11/T22: a lost D1 response still protects the earlier resume at alarm", async (t) => {
  const f = fixture(t, true);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 10_000, deadline: 70_000 };
  f.saveHand(f.hand);
  f.socket("B");
  f.faults.loseReceiptResponse = true;
  f.advance(59_000);
  assert.equal((await f.table.fetch(f.request("A"))).status, 503);
  assert.deepEqual(f.saved(), f.hand);
  assert.equal(f.transactionCount(), 0);
  assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM resume_receipts").get()!.n, 1);
  f.faults.loseReceiptResponse = false;
  f.advance(60_100);
  await assert.rejects(f.recreate().alarm(), /synthetic cleanup failure/);
  assert.deepEqual(f.saved().clock.result, {
    kind: "invalid",
    reason: "serviceFailure",
    at: 60_100,
  });
  assert.equal(finalizations, 0);
  assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 0);
});

test("T11/T22: an unavailable fence holds a loss without retrying its save", async (t) => {
  const f = fixture(t, true);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 10_000, deadline: 70_000 };
  f.saveHand(f.hand);
  f.socket("B");
  f.advance(60_100);
  f.faults.receiptError = true;
  await assert.rejects(f.table.alarm(), /receipt unavailable/);
  assert.deepEqual(f.saved(), { ...f.hand, pendingPresence: { kind: "alarm", at: 60_100 } });
  assert.equal(f.transactionCount(), 1);
  assert.equal(f.faults.receiptStatements, 1);
  assert.equal(finalizations, 0);
  assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 0);
  f.faults.receiptError = false;
  await assert.rejects(f.recreate().alarm(), /synthetic cleanup failure/);
  assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser: "A", at: 60_100 });
  assert.equal(finalizations, 1);
  assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 1);
});

test("T11/T16/T22: a due loss keeps its earlier cause when the peer later disappears", async (t) => {
  for (const loser of ["A", "B"] as const) {
    for (const source of ["alarm", "message", "reconnect"] as const) {
      for (const failure of ["before", "lost"] as const) {
        await t.test(`${loser}, ${source}, ${failure}`, async (t) => {
          const f = fixture(t, true);
          const peer = loser === "A" ? "B" : "A";
          f.hand.clock.connections[loser].disconnectedAt = 100;
          f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
          f.saveHand(f.hand);
          const ws = f.socket(peer);
          f.advance(60_100);
          if (failure === "before") f.faults.fenceError = true;
          else f.faults.loseFenceResponse = true;
          try {
            if (source === "alarm") await f.table.alarm();
            else if (source === "message") await f.table.webSocketMessage(ws, "{}");
            else await f.table.fetch(f.request(loser));
          } catch {
            // The unresolved fence keeps the terminal decision on hold.
          }
          assert.equal(f.saved().clock.result, null);
          assert.equal(finalizations, 0);
          f.faults.fenceError = false;
          f.faults.loseFenceResponse = false;
          ws.close();
          f.advance(63_100);
          try {
            await f.recreate().alarm();
          } catch {
            // The fixture intentionally fails final table cleanup.
          }
          assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser, at: 60_100 });
          assert.equal(finalizations, 1);
        });
      }
    }
  }
});

test("T11/T16/T22: a valid close retains its event time across a fence outage", async (t) => {
  for (const loser of ["A", "B"] as const) {
    for (const failure of ["before", "lost"] as const) {
      for (const followup of ["alarm", "reconnect", "overdue reconnect", "recovery"] as const) {
        await t.test(`${loser}, ${failure}, ${followup}`, async (t) => {
          const f = fixture(t, true);
          const peer = loser === "A" ? "B" : "A";
          f.hand.clock.connections[loser].disconnectedAt = 100;
          f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
          f.saveHand(f.hand);
          const ws = f.socket(peer);
          f.advance(60_100);
          if (failure === "before") f.faults.receiptError = true;
          else f.faults.loseReceiptResponse = true;
          ws.close();
          await assert.rejects(f.table.webSocketClose(ws));
          assert.equal(f.saved().clock.result, null);
          assert.equal(finalizations, 0);
          assert.equal(
            f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n,
            0,
          );
          f.faults.receiptError = false;
          f.faults.loseReceiptResponse = false;
          f.advance(63_100);
          const table = f.recreate();
          try {
            if (followup === "alarm") await table.alarm();
            else if (followup === "reconnect") await table.fetch(f.request(peer));
            else if (followup === "overdue reconnect") await table.fetch(f.request(loser));
            else await table.fetch(f.recover(peer));
          } catch {
            // The fixture intentionally fails final table cleanup.
          }
          assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser, at: 60_100 });
          assert.equal(finalizations, 1);
          assert.equal(
            f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n,
            1,
          );
        });
      }
    }
  }
});

test("T11/T22: a single failed hold write preserves the original close or alarm", async (t) => {
  for (const loser of ["A", "B"] as const) {
    for (const source of ["close", "alarm"] as const) {
      await t.test(`${loser}, ${source}`, async (t) => {
        const f = fixture(t, true);
        const peer = loser === "A" ? "B" : "A";
        f.hand.clock.connections[loser].disconnectedAt = 100;
        f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
        f.saveHand(f.hand);
        const ws = f.socket(peer);
        f.advance(60_100);
        f.faults.transactions.add(1);
        if (source === "close") ws.close();
        await assert.rejects(
          source === "close" ? f.table.webSocketClose(ws) : f.table.alarm(),
          /synthetic transaction failure/,
        );
        assert.equal(f.faults.receiptStatements, 0);
        assert.equal(f.transactionCount(), 2);
        assert.deepEqual(
          f.saved().pendingPresence,
          source === "close"
            ? { kind: "close", seat: peer, generation: 1, at: 60_100 }
            : { kind: "alarm", at: 60_100 },
        );
        ws.close();
        f.advance(63_100);
        try {
          await f.recreate().alarm();
        } catch {
          // The fixture intentionally fails final table cleanup.
        }
        assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser, at: 60_100 });
        assert.equal(finalizations, 1);
        assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 1);
      });
    }
  }
});

test("T11/T22: a hold retries only after confirming the unchanged saved hand", async (t) => {
  for (const loser of ["A", "B"] as const) {
    for (const source of ["close", "alarm"] as const) {
      for (const failure of ["all writes", "load", "sync"] as const) {
        await t.test(`${loser}, ${source}, ${failure}`, async (t) => {
          const f = fixture(t, true);
          const peer = loser === "A" ? "B" : "A";
          f.hand.clock.connections[loser].disconnectedAt = 100;
          f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
          f.saveHand(f.hand);
          const ws = f.socket(peer);
          f.advance(60_100);
          if (failure === "all writes") f.faults.allWrites = true;
          else if (failure === "load") {
            f.faults.transactions.add(1);
            f.faults.loadAfterTransaction = true;
          } else f.faults.syncs.add(1);
          if (source === "close") ws.close();
          await assert.rejects(source === "close" ? f.table.webSocketClose(ws) : f.table.alarm());
          assert.equal(f.faults.receiptStatements, 0);
          assert.equal(f.transactionCount(), failure === "all writes" ? 2 : 1);
          assert.equal(!!f.saved().pendingPresence, failure === "sync");
          assert.equal(f.faults.loadFailed, failure === "load");
          f.faults.allWrites = false;
          ws.close();
          f.advance(63_100);
          try {
            await f.recreate().alarm();
          } catch {
            // The fixture intentionally fails final table cleanup.
          }
          assert.deepEqual(
            f.saved().clock.result,
            failure === "sync"
              ? { kind: "disconnect", loser, at: 60_100 }
              : { kind: "invalid", reason: "serviceFailure", at: 60_100 },
          );
          assert.equal(finalizations, failure === "sync" ? 1 : 0);
        });
      }
    }
  }
});

test("T11/T22: a close hold distinguishes a lost sync response from a lost write", async (t) => {
  for (const loser of ["A", "B"] as const) {
    for (const failure of ["sync", "write"] as const) {
      await t.test(`${loser}, ${failure}`, async (t) => {
        const f = fixture(t, true);
        const peer = loser === "A" ? "B" : "A";
        f.hand.clock.connections[loser].disconnectedAt = 100;
        f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
        f.saveHand(f.hand);
        const ws = f.socket(peer);
        ws.close();
        f.advance(60_100);
        if (failure === "sync") f.faults.syncs.add(1);
        else f.faults.allWrites = true;
        await assert.rejects(f.table.webSocketClose(ws));
        assert.equal(f.faults.receiptStatements, 0);
        assert.equal(f.saved().clock.result, null);
        if (failure === "sync")
          assert.deepEqual(f.saved().pendingPresence, {
            kind: "close",
            seat: peer,
            generation: 1,
            at: 60_100,
          });
        else assert.equal(f.saved().pendingPresence, undefined);
        f.faults.allWrites = false;
        f.advance(63_100);
        try {
          await f.recreate().alarm();
        } catch {
          // The fixture intentionally fails final table cleanup.
        }
        assert.deepEqual(
          f.saved().clock.result,
          failure === "sync"
            ? { kind: "disconnect", loser, at: 60_100 }
            : { kind: "invalid", reason: "serviceFailure", at: 60_100 },
        );
        assert.equal(finalizations, failure === "sync" ? 1 : 0);
      });
    }
  }
});

test("T11/T22: a lost fence response holds the loss until a successful retry", async (t) => {
  const f = fixture(t, true);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 10_000, deadline: 70_000 };
  f.saveHand(f.hand);
  f.socket("B");
  f.advance(60_100);
  f.faults.loseReceiptResponse = true;
  await assert.rejects(f.table.alarm(), /receipt response lost/);
  assert.deepEqual(f.saved(), { ...f.hand, pendingPresence: { kind: "alarm", at: 60_100 } });
  assert.equal(f.transactionCount(), 1);
  assert.equal(
    f.accountDb!.prepare("SELECT received_at FROM resume_receipts").get()!.received_at,
    null,
  );
  assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 0);
  f.faults.loseReceiptResponse = false;
  await assert.rejects(f.recreate().alarm(), /synthetic cleanup failure/);
  assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser: "A", at: 60_100 });
  assert.equal(finalizations, 1);
  assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 1);
});

test("T11/T22: an old table cannot decide a loss after the seat moves", async (t) => {
  const f = fixture(t, true);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 10_000, deadline: 70_000 };
  f.saveHand(f.hand);
  f.socket("B");
  f.accountDb!.prepare("UPDATE seat_reservations SET room_id = ? WHERE seat = 'A'").run("new-room");
  f.advance(60_100);
  await assert.rejects(f.table.alarm());
  assert.deepEqual(f.saved(), { ...f.hand, pendingPresence: { kind: "alarm", at: 60_100 } });
  assert.equal(f.transactionCount(), 1);
  assert.equal(finalizations, 0);
  assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 0);
});

test("T11/T17: a mismatched match receipt holds the loss until the inconsistency is resolved", async (t) => {
  const f = fixture(t, true);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 10_000, deadline: 70_000 };
  f.saveHand(f.hand);
  f.socket("B");
  f.accountDb!.prepare(`INSERT INTO resume_receipts (reservation_id, match_id, generation, disconnected_at, received_at)
      VALUES (?, ?, ?, ?, ?)`).run("reservation", "old-match", 1, 100, 59_000);
  f.advance(60_100);
  await assert.rejects(f.table.alarm(), /Unable to resolve disconnect receipt/);
  assert.deepEqual(f.saved(), { ...f.hand, pendingPresence: { kind: "alarm", at: 60_100 } });
  assert.equal(f.transactionCount(), 1);
  assert.equal(finalizations, 0);
  assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 0);
  assert.equal(
    f.accountDb!.prepare("SELECT match_id FROM resume_receipts").get()!.match_id,
    "old-match",
  );

  f.accountDb!.prepare("DELETE FROM resume_receipts WHERE reservation_id = ?").run("reservation");
  await assert.rejects(f.recreate().alarm(), /synthetic cleanup failure/);
  assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser: "A", at: 60_100 });
  assert.equal(finalizations, 1);
  assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 1);
  await assert.rejects(f.recreate().alarm(), /synthetic cleanup failure/);
  assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 1);
});

test("T11/T22: a missing socket can be admitted before its absence is saved", async (t) => {
  const f = fixture(t, true);
  f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
  f.saveHand(f.hand);
  f.socket("B");
  f.advance(11_000);
  f.faults.allWrites = true;
  assert.equal((await f.table.fetch(f.request("A"))).status, 503);
  assert.equal(f.saved().clock.connections.A.disconnectedAt, null);
  const row = f.accountDb!.prepare("SELECT disconnected_at FROM resume_receipts").get();
  assert.equal(row!.disconnected_at, null);
  f.faults.allWrites = false;
  assert.equal((await f.recreate().fetch(f.recover("B"))).status, 204);
  assert.equal(f.saved().clock.connections.A.disconnectedAt, 11_000);
  f.advance(71_000);
  await assert.rejects(f.recreate().alarm(), /synthetic cleanup failure/);
  assert.deepEqual(f.saved().clock.result, {
    kind: "invalid",
    reason: "serviceFailure",
    at: 71_000,
  });
  assert.equal(finalizations, 0);
});

test("T11/T22: an opponent message also fences an unresolved disconnect loss", async (t) => {
  const f = fixture(t, true);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 10_000, deadline: 70_000 };
  f.saveHand(f.hand);
  const peer = f.socket("B");
  f.advance(59_000);
  f.faults.allWrites = true;
  assert.equal((await f.table.fetch(f.request("A"))).status, 503);
  f.faults.allWrites = false;
  f.advance(60_100);
  await f.recreate().webSocketMessage(peer, "{}");
  assert.deepEqual(f.saved().clock.result, {
    kind: "invalid",
    reason: "serviceFailure",
    at: 60_100,
  });
  assert.equal(finalizations, 0);
});

test("T11/T17: stale, invalid and connected requests do not create a receipt", async (t) => {
  const f = fixture(t, true);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.saveHand(f.hand);
  f.socket("B");
  f.advance(59_000);
  assert.equal((await f.table.fetch(f.request("A", 0))).status, 200);
  assert.equal((await f.table.fetch(f.request("A", 1, { playerId: "wrong" }))).status, 403);
  assert.equal((await f.table.fetch(f.request("A", 1, { sessionId: "wrong" }))).status, 403);
  assert.equal((await f.table.fetch(f.request("A", 1, { expiresAt: 59_000 }))).status, 403);
  assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM resume_receipts").get()!.n, 0);
  f.hand.clock.connections.A.disconnectedAt = null;
  f.saveHand(f.hand);
  f.socket("A");
  const statements = f.faults.receiptStatements;
  assert.equal((await f.table.fetch(f.request("A"))).status, 200);
  assert.equal(f.faults.receiptStatements, statements);
  assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM resume_receipts").get()!.n, 0);
});

test("beta socket admission holds pending login reconciliation before table changes", async (t) => {
  const f = fixture(t, true);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.saveHand(f.hand);
  f.pendingLogin();
  f.advance(59_000);
  assert.equal((await f.table.fetch(f.request("A"))).status, 503);
  assert.deepEqual(f.saved(), f.hand);
  assert.equal(f.transactionCount(), 0);
  assert.equal(f.faults.receiptStatements, 0);
});

test("ordinary connected messages do not access the receipt store", async (t) => {
  const f = fixture(t, true);
  const a = f.socket("A");
  f.socket("B");
  f.advance(200);
  f.events.length = 0;
  await f.table.webSocketMessage(a, "{}");
  assert.deepEqual(f.events, ["sql", "sql", "kv"]);
  f.events.length = 0;
  await f.table.webSocketMessage(a, "{}");
  assert.deepEqual(f.events, ["sql", "kv"]);
  assert.equal(f.faults.receiptStatements, 0);
  assert.deepEqual(f.saved(), f.hand);
});

test("T11/T16: a request at the deadline creates no resume receipt", async (t) => {
  const f = fixture(t, true);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 10_000, deadline: 70_000 };
  f.saveHand(f.hand);
  f.socket("B");
  f.advance(60_100);
  f.faults.receiptError = true;
  assert.equal((await f.table.fetch(f.request("A"))).status, 503);
  assert.equal(f.faults.receiptStatements, 1);
  assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM resume_receipts").get()!.n, 0);
  assert.deepEqual(f.saved(), { ...f.hand, pendingPresence: { kind: "alarm", at: 60_100 } });
});

test("T11/T16/T23: decisive beta resume survives gate and fence failures", async (t) => {
  for (const loser of ["A", "B"] as const) {
    for (const failure of [
      "gate response",
      "fence before",
      "fence response",
      "all writes",
    ] as const) {
      for (const followup of ["alarm", "returning seat", "overdue seat", "recovery"] as const) {
        await t.test(`${loser}, ${failure}, ${followup}`, async (t) => {
          const f = fixture(t, true);
          const returning = loser === "A" ? "B" : "A";
          f.hand.clock.connections[loser].disconnectedAt = 100;
          f.hand.clock.connections[returning].disconnectedAt = 55_100;
          f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
          f.saveHand(f.hand);
          f.advance(62_100);
          if (failure === "gate response") f.faults.loseGateResponse = true;
          if (failure === "fence before") f.faults.fenceError = true;
          if (failure === "fence response") f.faults.loseFenceResponse = true;
          if (failure === "all writes") f.faults.allWrites = true;
          assert.equal((await f.table.fetch(f.request(returning))).status, 503);
          assert.equal(f.saved().clock.result, null);
          assert.equal(finalizations, 0);
          assert.equal(
            f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n,
            0,
          );
          const evidence = f
            .accountDb!.prepare(
              "SELECT decisive_received_at AS at FROM resume_receipts WHERE reservation_id = ?",
            )
            .get(returning === "A" ? "reservation" : "other-reservation");
          assert.equal(evidence!.at, 62_100);
          f.faults.loseGateResponse = false;
          f.faults.fenceError = false;
          f.faults.loseFenceResponse = false;
          f.faults.allWrites = false;
          f.advance(followup === "alarm" ? 65_100 : 63_100);
          const table = f.recreate();
          try {
            if (followup === "alarm") await table.alarm();
            else if (followup === "recovery") await table.fetch(f.recover(returning));
            else await table.fetch(f.request(followup === "returning seat" ? returning : loser));
          } catch {
            // The fixture intentionally fails final table cleanup.
          }
          assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser, at: 62_100 });
          assert.equal(finalizations, 1);
          assert.equal(
            f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n,
            1,
          );
        });
      }
    }
  }
});

test("T11/T23: the both-missing fence blocks a delayed crossing even with prior receipts", async (t) => {
  for (const loser of ["A", "B"] as const) {
    for (const protectedSeat of [false, true]) {
      for (const earlierReturning of [false, true]) {
        await t.test(
          `${loser}, protected ${protectedSeat}, prior ${earlierReturning}`,
          async (t) => {
            const f = fixture(t, true);
            const returning = loser === "A" ? "B" : "A";
            f.hand.clock.connections[loser].disconnectedAt = 100;
            f.hand.clock.connections[returning].disconnectedAt = 55_100;
            f.hand.clock.decision = {
              ...f.hand.clock.decision!,
              openedAt: 11_000,
              deadline: 71_000,
            };
            f.saveHand(f.hand);
            const key = (seat: Seat) => ({
              playerId: seat === "A" ? "player" : "other",
              reservationId: seat === "A" ? "reservation" : "other-reservation",
              roomId: "room",
              seat,
              matchId: "match",
              generation: 1,
              sessionId: `session-${seat}`,
              sessionGeneration: 1,
              disconnectedAt: seat === loser ? 100 : 55_100,
              receivedAt: 59_000,
            });
            if (protectedSeat)
              assert.equal(await admitReceipt(sqlite(f.accountDb!), key(loser)), true);
            if (earlierReturning)
              assert.equal(await admitReceipt(sqlite(f.accountDb!), key(returning)), true);
            let admitted: boolean | undefined;
            f.faults.afterFence = async () => {
              admitted = await admitReceipt(sqlite(f.accountDb!), {
                ...key(returning),
                receivedAt: 62_100,
                peer: { generation: 1, disconnectedAt: 100 },
              });
            };
            f.advance(65_100);
            try {
              await f.table.alarm();
            } catch {
              // The fixture intentionally fails final table cleanup.
            }
            assert.equal(admitted, false);
            assert.deepEqual(f.saved().clock.result, {
              kind: "invalid",
              reason: "bothMissing",
              at: 65_100,
            });
            assert.equal(finalizations, 0);
          },
        );
      }
    }
  }
});

test("T11/T16/T23: a decisive commit after an empty lookup precedes both-missing expiry", async (t) => {
  for (const loser of ["A", "B"] as const) {
    await t.test(loser, async (t) => {
      const f = fixture(t, true);
      const returning = loser === "A" ? "B" : "A";
      f.hand.clock.connections[loser].disconnectedAt = 100;
      f.hand.clock.connections[returning].disconnectedAt = 55_100;
      f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
      f.saveHand(f.hand);
      f.faults.afterDecisiveRead = async () => {
        assert.equal(
          await admitReceipt(sqlite(f.accountDb!), {
            playerId: returning === "A" ? "player" : "other",
            reservationId: returning === "A" ? "reservation" : "other-reservation",
            roomId: "room",
            seat: returning,
            matchId: "match",
            generation: 1,
            sessionId: `session-${returning}`,
            sessionGeneration: 1,
            disconnectedAt: 55_100,
            receivedAt: 62_100,
            peer: { generation: 1, disconnectedAt: 100 },
          }),
          true,
        );
      };
      f.advance(65_100);
      await assert.rejects(f.table.alarm());
      assert.equal(f.saved().clock.result, null);
      f.advance(65_101);
      try {
        await f.recreate().alarm();
      } catch {
        // The fixture intentionally fails final table cleanup.
      }
      assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser, at: 62_100 });
      assert.equal(finalizations, 1);
    });
  }
});

test("T11/T16/T23: an older decisive commit after lookup supersedes the candidate", async (t) => {
  for (const loser of ["A", "B"] as const) {
    for (const mode of ["presented", "unpresented", "failed marker", "automatic"] as const) {
      await t.test(`${loser}, ${mode}`, async (t) => {
        const f = fixture(t, true);
        const returning: Seat = loser === "A" ? "B" : "A";
        f.hand.clock.connections[loser].disconnectedAt = 100;
        if (mode === "failed marker") f.hand.clock.connections[loser].failedResume = true;
        f.hand.clock.connections[returning].disconnectedAt = 55_100;
        f.hand.clock.decision =
          mode === "unpresented"
            ? null
            : mode === "automatic"
              ? { ...f.hand.clock.decision!, openedAt: 3_000, deadline: 63_000 }
              : { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
        f.saveHand(f.hand);
        if (mode === "automatic") finishOnReplay = true;
        const input = {
          playerId: returning === "A" ? "player" : "other",
          reservationId: returning === "A" ? "reservation" : "other-reservation",
          roomId: "room",
          seat: returning,
          matchId: "match",
          generation: 1,
          sessionId: `session-${returning}`,
          sessionGeneration: 1,
          disconnectedAt: 55_100,
          peer: { generation: 1, disconnectedAt: 100 },
        } as const;
        assert.equal(
          await admitReceipt(sqlite(f.accountDb!), { ...input, receivedAt: 63_100 }),
          true,
        );
        f.faults.afterDecisiveRead = async () => {
          assert.equal(
            await admitReceipt(sqlite(f.accountDb!), { ...input, receivedAt: 62_100 }),
            true,
          );
        };
        f.advance(64_100);
        await assert.rejects(f.table.alarm());
        assert.equal(f.saved().clock.result, null);
        assert.equal(finalizations, 0);
        f.advance(64_101);
        try {
          await f.recreate().alarm();
        } catch {
          // The fixture intentionally fails final table cleanup.
        }
        const expected =
          mode === "presented" || mode === "automatic"
            ? { kind: "disconnect", loser, at: 62_100 }
            : { kind: "invalid", reason: "serviceFailure", at: 62_100 };
        assert.deepEqual(f.saved().clock.result, expected);
        assert.equal(finalizations, mode === "presented" || mode === "automatic" ? 1 : 0);
      });
    }
  }
});

test("T11/T16/T23: a later protected receipt cannot outrank an older decisive commit", async (t) => {
  for (const loser of ["A", "B"] as const) {
    await t.test(loser, async (t) => {
      const f = fixture(t, true);
      const returning: Seat = loser === "A" ? "B" : "A";
      f.hand.clock.connections[loser].disconnectedAt = 100;
      f.hand.clock.connections[returning].disconnectedAt = 55_100;
      f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
      f.saveHand(f.hand);
      const key = (seat: Seat) => ({
        playerId: seat === "A" ? "player" : "other",
        reservationId: seat === "A" ? "reservation" : "other-reservation",
        roomId: "room",
        seat,
        matchId: "match",
        generation: 1,
        sessionId: `session-${seat}`,
        sessionGeneration: 1,
        disconnectedAt: seat === loser ? 100 : 55_100,
      });
      assert.equal(
        await admitReceipt(sqlite(f.accountDb!), { ...key(loser), receivedAt: 62_500 }),
        true,
      );
      const crossing = { ...key(returning), peer: { generation: 1, disconnectedAt: 100 } };
      assert.equal(
        await admitReceipt(sqlite(f.accountDb!), { ...crossing, receivedAt: 63_100 }),
        true,
      );
      f.faults.afterDecisiveRead = async () => {
        assert.equal(
          await admitReceipt(sqlite(f.accountDb!), { ...crossing, receivedAt: 62_100 }),
          true,
        );
      };
      f.advance(64_100);
      await assert.rejects(f.table.alarm());
      assert.equal(f.saved().clock.result, null);
      f.advance(64_101);
      try {
        await f.recreate().alarm();
      } catch {
        // The fixture intentionally fails final table cleanup.
      }
      assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser, at: 62_100 });
      assert.equal(finalizations, 1);
    });
  }
});

test("T11/T16/T23: an earlier automatic ending survives a positive seal", async (t) => {
  for (const loser of ["A", "B"] as const) {
    await t.test(loser, async (t) => {
      const f = fixture(t, true);
      const returning: Seat = loser === "A" ? "B" : "A";
      f.hand.clock.connections[loser].disconnectedAt = 100;
      f.hand.clock.connections[returning].disconnectedAt = 55_100;
      f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 3_000, deadline: 63_000 };
      f.saveHand(f.hand);
      const input = {
        playerId: returning === "A" ? "player" : "other",
        reservationId: returning === "A" ? "reservation" : "other-reservation",
        roomId: "room",
        seat: returning,
        matchId: "match",
        generation: 1,
        sessionId: `session-${returning}`,
        sessionGeneration: 1,
        disconnectedAt: 55_100,
        peer: {
          reservationId: loser === "A" ? "reservation" : "other-reservation",
          generation: 1,
          disconnectedAt: 100,
        },
        windowVersion: 0,
      } as const;
      assert.equal(
        await admitReceipt(sqlite(f.accountDb!), { ...input, receivedAt: 63_100 }),
        true,
      );
      let stale: boolean | undefined;
      f.faults.afterFence = async () => {
        stale = await admitReceipt(sqlite(f.accountDb!), { ...input, receivedAt: 62_100 });
      };
      finishOnReplay = true;
      f.advance(64_100);
      try {
        await f.table.alarm();
      } catch {
        // The fixture intentionally fails final table cleanup.
      }
      assert.equal(stale, false);
      assert.deepEqual(f.saved().clock.result, { kind: "settled", at: 63_000 });
      assert.equal(finalizations, 1);
    });
  }
});

test("T11/T17/T23: a window barrier rejects stale admission but permits a fresh same-time return", async (t) => {
  for (const loser of ["A", "B"] as const) {
    await t.test(loser, async (t) => {
      const f = fixture(t, true);
      const returning: Seat = loser === "A" ? "B" : "A";
      f.hand.clock.connections[loser].disconnectedAt = 100;
      f.hand.clock.connections[returning].disconnectedAt = 55_100;
      f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
      f.saveHand(f.hand);
      const reservationId = returning === "A" ? "reservation" : "other-reservation";
      let stale: boolean | undefined;
      f.faults.afterFence = async () => {
        stale = await admitReceipt(sqlite(f.accountDb!), {
          playerId: returning === "A" ? "player" : "other",
          reservationId,
          roomId: "room",
          seat: returning,
          matchId: "match",
          generation: 1,
          sessionId: `session-${returning}`,
          sessionGeneration: 1,
          disconnectedAt: 55_100,
          receivedAt: 60_100,
          peer: {
            reservationId: loser === "A" ? "reservation" : "other-reservation",
            generation: 1,
            disconnectedAt: 100,
          },
          windowVersion: 0,
        });
      };
      f.advance(60_100);
      await f.table.alarm();
      assert.equal(stale, false);
      assert.equal(f.saved().clock.result, null);
      assert.equal(
        f
          .accountDb!.prepare("SELECT count(*) AS n FROM resume_receipts WHERE reservation_id = ?")
          .get(reservationId)!.n,
        0,
      );
      await f.recreate().fetch(f.request(returning));
      assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser, at: 60_100 });
      assert.equal(finalizations, 1);
    });
  }
});

test("beta ingress enforces message limits before a failing storage read", async (t) => {
  for (const failure of ["first", "hand"] as const) {
    for (const kind of ["oversize", "utf8", "binary", "rate"] as const) {
      await t.test(`${failure}, ${kind}`, async (t) => {
        const f = fixture(t, true);
        const ws = f.socket("A");
        f.socket("B");
        f.advance(200);
        f.faults.sqlReadError = failure;
        if (kind === "rate") {
          for (let i = 0; i < 16; i++) await f.table.webSocketMessage(ws, "{}");
          assert.equal(ws.readyState, 1);
          assert.equal((ws.link as { count: number }).count, 16);
          assert.equal(
            ws.messages.filter((message) => JSON.parse(message).type === "held").length,
            16,
          );
        }
        f.events.length = 0;
        const before = ws.messages.length;
        const data =
          kind === "oversize"
            ? "x".repeat(4097)
            : kind === "utf8"
              ? `${"あ".repeat(1365)}aa`
              : kind === "binary"
                ? new Uint8Array([1]).buffer
                : "{}";
        await f.table.webSocketMessage(ws, data);
        assert.deepEqual(ws.closed, { code: 1008, reason: "limit" });
        assert.equal(ws.messages.length, before);
        assert.deepEqual(f.events, []);
        assert.equal(f.faults.receiptStatements, 0);
      });
    }
  }
});

test("restricted beta enforces ingress limits and stale reconnect replacement", async (t) => {
  await t.test("ingress", async (t) => {
    const f = fixture(t, "restricted");
    const ws = f.socket("A");
    f.faults.sqlReadError = "first";
    f.events.length = 0;
    await f.table.webSocketMessage(ws, "x".repeat(4097));
    assert.deepEqual(ws.closed, { code: 1008, reason: "limit" });
    assert.deepEqual(f.events, []);
  });
  await t.test("reconnect", async (t) => {
    const f = fixture(t, "restricted");
    f.hand.clock.connections.A.disconnectedAt = 100;
    f.hand.clock.connections.B.disconnectedAt = 55_100;
    f.hand.clock.connections.B.generation = 2;
    f.saveHand(f.hand);
    f.advance(62_100);
    assert.equal((await f.table.fetch(f.request("B", 1))).status, 200);
    const ws = f.offeredSocket()!;
    assert.deepEqual(
      ws.messages.map((message) => JSON.parse(message)),
      [{ type: "replaced" }],
    );
    assert.deepEqual(ws.closed, { code: 4001, reason: "replaced" });
    assert.equal(f.transactionCount(), 0);
    assert.deepEqual(f.saved(), f.hand);
    assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM resume_receipts").get()!.n, 0);
  });
});

test("beta ingress accepts a 4096-byte message before reporting a storage outage", async (t) => {
  const f = fixture(t, true);
  const ws = f.socket("A");
  f.advance(200);
  f.faults.sqlReadError = "hand";
  await f.table.webSocketMessage(ws, `${"あ".repeat(1365)}a`);
  assert.equal(ws.readyState, 1);
  assert.equal((ws.link as { count: number }).count, 1);
  assert.deepEqual(
    ws.messages.map((message) => JSON.parse(message)),
    [{ type: "held" }],
  );
  assert.equal(f.faults.receiptStatements, 0);
});

test("beta ingress rejects unattached sockets without touching storage", async (t) => {
  for (const missing of [undefined, null] as const) {
    for (const event of ["message", "close"] as const) {
      await t.test(`${missing}, ${event}`, async (t) => {
        const f = fixture(t, true);
        const ws = f.socket("A");
        ws.link = missing;
        f.events.length = 0;
        if (event === "message") await f.table.webSocketMessage(ws, "{}");
        else await f.table.webSocketClose(ws);
        assert.deepEqual(f.events, []);
        assert.equal(f.faults.receiptStatements, 0);
        assert.equal(f.transactionCount(), 0);
        assert.deepEqual(ws.messages, []);
      });
    }
  }
});

test("T11/T17/T23: stale messages and closes do not advance a resume window", async (t) => {
  for (const earlier of ["A", "B"] as const) {
    for (const event of ["message", "close"] as const) {
      for (const old of ["generation", "disconnected"] as const) {
        await t.test(`${earlier}, ${event}, ${old}`, async (t) => {
          const f = fixture(t, true);
          const later = earlier === "A" ? "B" : "A";
          const ws = f.socket(later);
          f.hand.clock.connections[earlier].disconnectedAt = 100;
          f.hand.clock.connections[later].disconnectedAt = 55_100;
          if (old === "generation") f.hand.clock.connections[later].generation = 2;
          f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
          f.saveHand(f.hand);
          f.advance(62_100);
          if (event === "message") await f.table.webSocketMessage(ws, "{}");
          else await f.table.webSocketClose(ws);
          assert.equal(f.faults.receiptStatements, 0);
          assert.equal(f.transactionCount(), 0);
          assert.deepEqual(f.saved(), f.hand);
          assert.equal(
            f.accountDb!.prepare("SELECT count(*) AS n FROM resume_receipts").get()!.n,
            0,
          );
        });
      }
    }
  }
});

test("T17: unauthorized socket events cannot cause a disconnect decision", async (t) => {
  for (const event of ["message", "close"] as const) {
    for (const invalid of ["player", "reservation", "session", "generation"] as const) {
      await t.test(`${event}, ${invalid}`, async (t) => {
        const f = fixture(t, true);
        f.hand.clock.connections.A.disconnectedAt = 100;
        f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 10_000, deadline: 70_000 };
        f.saveHand(f.hand);
        const ws = f.socket("B");
        const link = ws.link as Record<string, unknown>;
        if (invalid === "player") link.playerId = "other-player";
        if (invalid === "reservation") link.reservationId = "other-reservation-id";
        if (invalid === "generation") link.generation = 0;
        if (invalid === "session") {
          Reflect.set(f.member("B"), "sessionGeneration", 1);
          link.sessionGeneration = 0;
        }
        f.advance(60_100);
        if (event === "message") await f.table.webSocketMessage(ws, "{}");
        else await f.table.webSocketClose(ws);
        assert.equal(f.faults.receiptStatements, 0);
        assert.equal(f.transactionCount(), 0);
        assert.deepEqual(f.saved(), f.hand);
        assert.equal(finalizations, 0);
      });
    }
  }
});

test("T11: a genuine close at session expiry still preserves the earlier deadline", async (t) => {
  const f = fixture(t, true);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 10_000, deadline: 70_000 };
  f.saveHand(f.hand);
  const ws = f.socket("B", 60_100);
  f.advance(60_100);
  ws.close();
  await assert.rejects(f.table.webSocketClose(ws), /synthetic cleanup failure/);
  assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser: "A", at: 60_100 });
  assert.equal(finalizations, 1);
});

test("T17: stale window reconnect is replaced only after current identity authentication", async (t) => {
  for (const earlier of ["A", "B"] as const) {
    for (const identity of [
      "valid",
      "session",
      "generation",
      "expired",
      "player",
      "revoked",
      "db expired",
      "unconfirmed",
    ] as const) {
      await t.test(`${earlier}, ${identity}`, async (t) => {
        const f = fixture(t, true);
        const later = earlier === "A" ? "B" : "A";
        f.hand.clock.connections[earlier].disconnectedAt = 100;
        f.hand.clock.connections[later].disconnectedAt = 55_100;
        f.hand.clock.connections[later].generation = 2;
        f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
        f.saveHand(f.hand);
        f.advance(62_100);
        const overrides =
          identity === "session"
            ? { sessionId: "invalid" }
            : identity === "generation"
              ? { sessionGeneration: 0 }
              : identity === "expired"
                ? { expiresAt: 62_100 }
                : identity === "player"
                  ? { playerId: "wrong" }
                  : {};
        if (identity === "revoked")
          f.accountDb!.prepare("DELETE FROM sessions WHERE session_id = ?").run(`session-${later}`);
        if (identity === "db expired")
          f.accountDb!.prepare("UPDATE sessions SET expires_at = 62100 WHERE session_id = ?").run(
            `session-${later}`,
          );
        if (identity === "unconfirmed")
          f.accountDb!.prepare("UPDATE seat_reservations SET confirmed = 0 WHERE seat = ?").run(
            later,
          );
        const response = await f.table.fetch(f.request(later, 1, overrides));
        if (identity === "valid") {
          assert.equal(response.status, 200);
          const ws = f.offeredSocket()!;
          assert.equal(ws.accepted, true);
          assert.deepEqual(
            ws.messages.map((message) => JSON.parse(message)),
            [{ type: "replaced" }],
          );
          assert.deepEqual(ws.closed, { code: 4001, reason: "replaced" });
          assert.equal(f.latestSocket(later), undefined);
        } else {
          assert.equal(response.status, identity === "unconfirmed" ? 503 : 403);
          assert.equal(f.offeredSocket(), undefined);
        }
        assert.deepEqual(f.saved(), f.hand);
        assert.equal(f.transactionCount(), 0);
        assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM resume_receipts").get()!.n, 0);
      });
    }
  }
});

test("T17: stale reconnect leaves an existing window version unchanged", async (t) => {
  for (const earlier of ["A", "B"] as const) {
    await t.test(earlier, async (t) => {
      const f = fixture(t, true);
      const later = earlier === "A" ? "B" : "A";
      f.hand.clock.connections[earlier].disconnectedAt = 100;
      f.hand.clock.connections[later].disconnectedAt = 55_100;
      f.hand.clock.connections[later].generation = 2;
      f.saveHand(f.hand);
      const id = earlier === "A" ? "reservation" : "other-reservation";
      f.accountDb!.prepare(`INSERT INTO resume_receipts
        (reservation_id, match_id, generation, window_version) VALUES (?, 'match', 1, 7)`).run(id);
      const before = f.accountDb!.prepare("SELECT * FROM resume_receipts").all();
      f.advance(62_100);
      assert.equal((await f.table.fetch(f.request(later, 1))).status, 200);
      const ws = f.offeredSocket()!;
      assert.deepEqual(
        ws.messages.map((message) => JSON.parse(message)),
        [{ type: "replaced" }],
      );
      assert.deepEqual(ws.closed, { code: 4001, reason: "replaced" });
      assert.deepEqual(f.accountDb!.prepare("SELECT * FROM resume_receipts").all(), before);
      assert.deepEqual(f.saved(), f.hand);
      assert.equal(f.transactionCount(), 0);
    });
  }
});

test("T17: a window does not turn an ineligible current socket into a resume", async (t) => {
  for (const previous of [1, null] as const) {
    await t.test(`previous ${previous}`, async (t) => {
      const f = fixture(t, true);
      f.hand.clock.connections.A.disconnectedAt = 100;
      f.hand.clock.connections.B.disconnectedAt = 55_100;
      f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
      f.saveHand(f.hand);
      f.socket("B");
      f.advance(62_100);
      const response = await f.table.fetch(f.request("B", previous));
      assert.equal(response.status, 409);
      assert.equal(f.offeredSocket(), undefined);
      assert.deepEqual(f.saved(), f.hand);
      assert.equal(f.transactionCount(), 0);
      assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM resume_receipts").get()!.n, 0);
    });
  }
});

test("T11/T17/T23: stale or unauthorized socket input does not advance the window", async (t) => {
  for (const loser of ["A", "B"] as const) {
    for (const bad of ["generation", "session"] as const) {
      await t.test(`${loser}, ${bad}`, async (t) => {
        const f = fixture(t, true);
        const returning: Seat = loser === "A" ? "B" : "A";
        f.hand.clock.connections[loser].disconnectedAt = 100;
        f.hand.clock.connections[returning].disconnectedAt = 55_100;
        f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
        f.saveHand(f.hand);
        f.advance(62_100);
        const response = await f.table.fetch(
          bad === "generation"
            ? f.request(returning, 2)
            : f.request(returning, 1, { sessionId: "invalid" }),
        );
        if (bad === "generation") {
          assert.equal(response.status, 200);
          const ws = f.offeredSocket()!;
          assert.equal(ws.accepted, true);
          assert.deepEqual(
            ws.messages.map((message) => JSON.parse(message)),
            [{ type: "replaced" }],
          );
          assert.deepEqual(ws.closed, { code: 4001, reason: "replaced" });
        } else assert.equal(response.status, 403);
        assert.deepEqual(f.saved(), f.hand);
        assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM resume_receipts").get()!.n, 0);
        assert.equal(finalizations, 0);
      });
    }
  }
});

test("T11/T16/T22: an unpresented decisive resume waits for its D1 fence", async (t) => {
  for (const loser of ["A", "B"] as const) {
    for (const failedResume of [false, true]) {
      for (const presented of failedResume ? [false, true] : [false]) {
        await t.test(
          `${loser}, failed resume ${failedResume}, presented ${presented}`,
          async (t) => {
            const f = fixture(t, true);
            const returning = loser === "A" ? "B" : "A";
            f.hand.clock.connections[loser].disconnectedAt = 100;
            if (failedResume) f.hand.clock.connections[loser].failedResume = true;
            f.hand.clock.connections[returning].disconnectedAt = 55_100;
            f.hand.clock.decision = presented
              ? { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 }
              : null;
            f.saveHand(f.hand);
            f.advance(62_100);
            f.faults.fenceError = true;
            assert.equal((await f.table.fetch(f.request(returning))).status, 503);
            assert.equal(f.saved().clock.result, null);
            assert.equal(finalizations, 0);
            f.faults.fenceError = false;
            f.advance(63_100);
            await f.recreate().fetch(f.request(loser));
            assert.deepEqual(f.saved().clock.result, {
              kind: "invalid",
              reason: "serviceFailure",
              at: 62_100,
            });
            assert.equal(finalizations, 0);
            assert.equal(
              f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n,
              0,
            );
          },
        );
      }
    }
  }
});

test("T16/T23: an earlier automatic settlement precedes a decisive crossing", async (t) => {
  const f = fixture(t, true);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.hand.clock.connections.B.disconnectedAt = 55_100;
  f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 1_000, deadline: 61_000 };
  f.saveHand(f.hand);
  f.advance(62_100);
  f.faults.loseGateResponse = true;
  assert.equal((await f.table.fetch(f.request("B"))).status, 503);
  assert.equal(f.saved().clock.result, null);
  f.faults.loseGateResponse = false;
  finishOnReplay = true;
  f.advance(63_100);
  await f.recreate().fetch(f.request("A"));
  assert.deepEqual(f.saved().clock.result, { kind: "settled", at: 61_000 });
  assert.equal(finalizations, 1);
  assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 1);
});

test("T11/T16/T23: a decisive admission committed before the other seat wins the race", async (t) => {
  for (const loser of ["A", "B"] as const) {
    for (const priorProtection of [false, true]) {
      await t.test(`${loser}, protected ${priorProtection}`, async (t) => {
        const f = fixture(t, true);
        const returning: Seat = loser === "A" ? "B" : "A";
        f.hand.clock.connections[loser].disconnectedAt = 100;
        f.hand.clock.connections[returning].disconnectedAt = 55_100;
        f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
        f.saveHand(f.hand);
        const key = (seat: Seat) => ({
          playerId: seat === "A" ? "player" : "other",
          reservationId: seat === "A" ? "reservation" : "other-reservation",
          roomId: "room",
          seat,
          matchId: "match",
          generation: 1,
          sessionId: `session-${seat}`,
          sessionGeneration: 1,
          disconnectedAt: seat === loser ? 100 : 55_100,
        });
        if (priorProtection)
          assert.equal(
            await admitReceipt(sqlite(f.accountDb!), { ...key(loser), receivedAt: 59_000 }),
            true,
          );
        assert.equal(
          await admitReceipt(sqlite(f.accountDb!), {
            ...key(returning),
            receivedAt: 62_100,
            peer: {
              reservationId: loser === "A" ? "reservation" : "other-reservation",
              generation: 1,
              disconnectedAt: 100,
            },
            windowVersion: 0,
          }),
          true,
        );
        f.advance(62_500);
        await f.table.fetch(f.request(loser));
        assert.deepEqual(
          f.saved().clock.result,
          priorProtection
            ? { kind: "invalid", reason: "serviceFailure", at: 62_100 }
            : { kind: "disconnect", loser, at: 62_100 },
        );
        assert.equal(finalizations, priorProtection ? 0 : 1);
        assert.equal(
          f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n,
          priorProtection ? 0 : 1,
        );
      });
    }
  }
});

test("T11/T17/T23: an authorized resume rejects an older in-flight admission without writing", async (t) => {
  for (const loser of ["A", "B"] as const) {
    for (const failure of ["transaction", "all writes", "sync lost", "confirmed"] as const) {
      await t.test(`${loser}, ${failure}`, async (t) => {
        const f = fixture(t, true);
        const returning: Seat = loser === "A" ? "B" : "A";
        f.hand.clock.connections[loser].disconnectedAt = 100;
        f.hand.clock.connections[returning].disconnectedAt = 55_100;
        f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
        f.saveHand(f.hand);
        if (failure === "transaction") f.faults.transactions.add(1);
        else if (failure === "all writes") f.faults.allWrites = true;
        else if (failure === "sync lost") {
          f.faults.syncs.add(1);
          f.faults.blockWritesAfterSyncLoss = true;
        }
        f.advance(62_500);
        assert.equal(
          (await f.table.fetch(f.request(loser))).status,
          failure === "confirmed" ? 200 : 503,
        );
        assert.equal(f.saved().clock.result, null);
        if (failure === "sync lost")
          assert.deepEqual(f.saved().clock.connections[loser], {
            generation: 2,
            disconnectedAt: null,
            resumePending: { disconnectedAt: 100 },
          });
        if (failure === "confirmed")
          assert.deepEqual(f.saved().clock.connections[loser], {
            generation: 2,
            disconnectedAt: null,
          });
        const reservationId = returning === "A" ? "reservation" : "other-reservation";
        assert.equal(
          await admitReceipt(sqlite(f.accountDb!), {
            playerId: returning === "A" ? "player" : "other",
            reservationId,
            roomId: "room",
            seat: returning,
            matchId: "match",
            generation: 1,
            sessionId: `session-${returning}`,
            sessionGeneration: 1,
            disconnectedAt: 55_100,
            receivedAt: 62_100,
            peer: {
              reservationId: loser === "A" ? "reservation" : "other-reservation",
              generation: 1,
              disconnectedAt: 100,
            },
            windowVersion: 0,
          }),
          false,
        );
        assert.equal(
          f
            .accountDb!.prepare(
              "SELECT count(*) AS n FROM resume_receipts WHERE reservation_id = ?",
            )
            .get(reservationId)!.n,
          0,
        );
        assert.equal(finalizations, 0);
        f.faults.allWrites = false;
        const fresh = await f.recreate().fetch(f.request(returning));
        if (failure === "confirmed") {
          assert.equal(fresh.status, 200);
          assert.equal(f.saved().clock.result, null);
          assert.equal(f.saved().clock.connections[returning].generation, 2);
        } else {
          assert.deepEqual(f.saved().clock.result, {
            kind: "invalid",
            reason: "serviceFailure",
            at: 62_500,
          });
        }
        assert.equal(finalizations, 0);
      });
    }
  }
});

test("T11/T16/T23: a delayed decisive admission precedes an automatic hand ending", async (t) => {
  for (const loser of ["A", "B"] as const) {
    for (const ending of ["settlement", "both missing during presentation"] as const) {
      await t.test(`${loser}, ${ending}`, async (t) => {
        const f = fixture(t, true);
        const returning: Seat = loser === "A" ? "B" : "A";
        f.hand.clock.connections[loser].disconnectedAt = 100;
        f.hand.clock.connections[returning].disconnectedAt = 55_100;
        f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 3_000, deadline: 63_000 };
        f.saveHand(f.hand);
        let admitted = false;
        f.faults.afterDecisiveRead = async () => {
          admitted = await admitReceipt(sqlite(f.accountDb!), {
            playerId: returning === "A" ? "player" : "other",
            reservationId: returning === "A" ? "reservation" : "other-reservation",
            roomId: "room",
            seat: returning,
            matchId: "match",
            generation: 1,
            sessionId: `session-${returning}`,
            sessionGeneration: 1,
            disconnectedAt: 55_100,
            receivedAt: 62_100,
            peer: { generation: 1, disconnectedAt: 100 },
          });
        };
        if (ending === "settlement") finishOnReplay = true;
        else f.faults.afterSync = () => f.advance(65_101);
        f.advance(64_000);
        try {
          await f.table.alarm();
        } catch {
          // An unresolved decision or the fixture's cleanup failure may stop this attempt.
        }
        assert.equal(admitted, true);
        if (!f.saved().clock.result) {
          f.advance(65_102);
          try {
            await f.recreate().alarm();
          } catch {
            // The fixture intentionally fails final table cleanup.
          }
        }
        assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser, at: 62_100 });
        assert.equal(finalizations, 1);
        assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 1);
      });
    }
  }
});

test("T11/T22: earlier protection takes priority over a decisive crossing", async (t) => {
  for (const loser of ["A", "B"] as const) {
    await t.test(loser, async (t) => {
      const f = fixture(t, true);
      const returning = loser === "A" ? "B" : "A";
      f.hand.clock.connections[loser].disconnectedAt = 100;
      f.hand.clock.connections[returning].disconnectedAt = 55_100;
      f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
      f.saveHand(f.hand);
      assert.equal(
        await admitReceipt(sqlite(f.accountDb!), {
          playerId: loser === "A" ? "player" : "other",
          reservationId: loser === "A" ? "reservation" : "other-reservation",
          roomId: "room",
          seat: loser,
          matchId: "match",
          generation: 1,
          sessionId: `session-${loser}`,
          sessionGeneration: 1,
          disconnectedAt: 100,
          receivedAt: 59_000,
        }),
        true,
      );
      f.advance(62_100);
      f.faults.loseGateResponse = true;
      assert.equal((await f.table.fetch(f.request(returning))).status, 503);
      f.faults.loseGateResponse = false;
      f.advance(63_100);
      await f.recreate().fetch(f.request(loser));
      assert.deepEqual(f.saved().clock.result, {
        kind: "invalid",
        reason: "serviceFailure",
        at: 62_100,
      });
      assert.equal(finalizations, 0);
      assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 0);
    });
  }
});

test("T16/T23: equal-time beta resumes follow their committed order", async (t) => {
  for (const loser of ["A", "B"] as const) {
    for (const first of ["overdue", "returning"] as const) {
      await t.test(`${loser}, ${first}`, async (t) => {
        const f = fixture(t, true);
        const returning = loser === "A" ? "B" : "A";
        f.hand.clock.connections[loser].disconnectedAt = 100;
        f.hand.clock.connections[returning].disconnectedAt = 55_100;
        f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
        f.saveHand(f.hand);
        f.advance(62_100);
        if (first === "overdue") {
          f.faults.allWrites = true;
          assert.equal((await f.table.fetch(f.request(loser))).status, 503);
          f.faults.allWrites = false;
          await f.recreate().fetch(f.request(returning));
          assert.deepEqual(f.saved().clock.result, {
            kind: "invalid",
            reason: "serviceFailure",
            at: 62_100,
          });
          assert.equal(finalizations, 0);
        } else {
          f.faults.loseGateResponse = true;
          assert.equal((await f.table.fetch(f.request(returning))).status, 503);
          f.faults.loseGateResponse = false;
          await f.recreate().fetch(f.request(loser));
          assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser, at: 62_100 });
          assert.equal(finalizations, 1);
        }
      });
    }
  }
});

test("T11/T22: an unavailable decisive lookup holds the table before new input", async (t) => {
  const f = fixture(t, true);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.hand.clock.connections.B.disconnectedAt = 55_100;
  f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
  f.saveHand(f.hand);
  f.advance(62_100);
  f.faults.decisiveReadError = true;
  assert.equal((await f.table.fetch(f.request("B"))).status, 503);
  assert.deepEqual(f.saved(), f.hand);
  assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM resume_receipts").get()!.n, 0);
  f.faults.decisiveReadError = false;
  await f.recreate().fetch(f.request("B"));
  assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser: "A", at: 62_100 });
});

test("T11/T23: a prior ordinary receipt does not move the decisive crossing", async (t) => {
  for (const loser of ["A", "B"] as const) {
    await t.test(loser, async (t) => {
      const f = fixture(t, true);
      const returning = loser === "A" ? "B" : "A";
      f.hand.clock.connections[loser].disconnectedAt = 100;
      f.hand.clock.connections[returning].disconnectedAt = 55_100;
      f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
      f.saveHand(f.hand);
      f.advance(59_000);
      f.faults.allWrites = true;
      assert.equal((await f.table.fetch(f.request(returning))).status, 503);
      f.faults.allWrites = false;
      f.advance(62_100);
      f.faults.fenceError = true;
      assert.equal((await f.table.fetch(f.request(returning))).status, 503);
      const row = f
        .accountDb!.prepare(
          "SELECT received_at, decisive_received_at FROM resume_receipts WHERE reservation_id = ?",
        )
        .get(returning === "A" ? "reservation" : "other-reservation")!;
      assert.equal(row.received_at, 59_000);
      assert.equal(row.decisive_received_at, 62_100);
      f.faults.fenceError = false;
      f.advance(63_100);
      await f.recreate().fetch(f.request(loser));
      assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser, at: 62_100 });
    });
  }
});

test("T11/T23: uncommitted, expired and wrong-seat crossings are not invented", async (t) => {
  for (const loser of ["A", "B"] as const) {
    for (const scenario of [
      "gate failure",
      "invalid session",
      "deadline",
      "overdue returns",
    ] as const) {
      await t.test(`${loser}, ${scenario}`, async (t) => {
        const f = fixture(t, true);
        const returning = loser === "A" ? "B" : "A";
        f.hand.clock.connections[loser].disconnectedAt = 100;
        f.hand.clock.connections[returning].disconnectedAt = 55_100;
        f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
        f.saveHand(f.hand);
        f.advance(scenario === "deadline" ? 65_100 : 62_100);
        if (scenario === "gate failure") f.faults.gateError = true;
        const seat = scenario === "overdue returns" ? loser : returning;
        const overrides = scenario === "invalid session" ? { sessionId: "invalid" } : {};
        const response = await f.table.fetch(f.request(seat, 1, overrides));
        if (scenario === "gate failure") assert.equal(response.status, 503);
        if (scenario === "invalid session") assert.equal(response.status, 403);
        if (scenario === "overdue returns") {
          assert.equal(response.status, 200);
          assert.equal(f.saved().clock.result, null);
          assert.equal(f.saved().clock.connections[returning].disconnectedAt, 55_100);
        } else if (scenario !== "deadline") {
          assert.equal(f.saved().clock.result, null);
          f.faults.gateError = false;
          f.advance(65_100);
          await assert.rejects(f.recreate().alarm(), /synthetic cleanup failure/);
          assert.deepEqual(f.saved().clock.result, {
            kind: "invalid",
            reason: "bothMissing",
            at: 65_100,
          });
        } else {
          assert.deepEqual(f.saved().clock.result, {
            kind: "invalid",
            reason: "bothMissing",
            at: 65_100,
          });
        }
        assert.equal(
          f
            .accountDb!.prepare(
              "SELECT count(*) AS n FROM resume_receipts WHERE decisive_received_at IS NOT NULL",
            )
            .get()!.n,
          0,
        );
      });
    }
  }
});

test("T11/T23: an expired peer is not authorized by the other seat's receipt", async (t) => {
  const f = fixture(t, true);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.hand.clock.connections.B.disconnectedAt = 58_900;
  f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 10_000, deadline: 70_000 };
  f.saveHand(f.hand);
  f.advance(62_000);
  await f.table.fetch(f.request("B"));
  assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser: "A", at: 62_000 });
  assert.equal(finalizations, 1);
});

test("T11/T17: a successful resume followed by a real close loses in the new generation", async (t) => {
  const f = fixture(t, true);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.saveHand(f.hand);
  f.socket("B");
  f.advance(100);
  assert.equal((await f.table.fetch(f.request("A"))).status, 200);
  const resumed = f.latestSocket("A")!;
  const old = f.socket("A");
  old.close();
  await f.table.webSocketClose(old);
  assert.equal(f.saved().clock.connections.A.generation, 2);
  assert.equal(f.saved().clock.connections.A.disconnectedAt, null);
  resumed.close();
  await f.table.webSocketClose(resumed);
  assert.deepEqual(f.saved().clock.connections.A, { generation: 2, disconnectedAt: 100 });
  f.advance(60_100);
  await assert.rejects(f.recreate().alarm(), /synthetic cleanup failure/);
  assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser: "A", at: 60_100 });
  assert.equal(finalizations, 1);
  assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 1);
  await assert.rejects(f.recreate().alarm(), /synthetic cleanup failure/);
  assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 1);
});

test("T11/T17: recovery before a resumed socket's close notification records a new loss", async (t) => {
  for (const seat of ["A", "B"] as const) {
    for (const notify of [false, true]) {
      await t.test(`${seat}, close notification ${notify}`, async (t) => {
        const f = fixture(t, true);
        const peer = seat === "A" ? "B" : "A";
        f.hand.clock.connections[seat].disconnectedAt = 100;
        f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 1_000, deadline: 61_000 };
        f.saveHand(f.hand);
        f.socket(peer);
        f.advance(500);
        assert.equal((await f.table.fetch(f.request(seat))).status, 200);
        const ws = f.latestSocket(seat)!;
        assert.equal(ws.readyState, 1);
        assert.ok(ws.messages.some((message) => JSON.parse(message).type === "snapshot"));
        const receipts = f.faults.receiptStatements;
        await f.table.webSocketMessage(ws, "{}");
        assert.ok(ws.messages.some((message) => JSON.parse(message).type === "rejected"));
        assert.equal(f.faults.receiptStatements, receipts);
        assert.deepEqual(f.saved().clock.connections[seat], {
          generation: 2,
          disconnectedAt: null,
        });
        assert.deepEqual(f.saved().clock.decision, f.hand.clock.decision);
        f.advance(600);
        ws.close();
        assert.equal((await f.recreate().fetch(f.recover(peer))).status, 204);
        if (notify) {
          f.advance(601);
          await f.recreate().webSocketClose(ws);
        }
        assert.deepEqual(f.saved().clock.connections[seat], { generation: 2, disconnectedAt: 600 });
        f.advance(60_600);
        await assert.rejects(f.recreate().alarm(), /synthetic cleanup failure/);
        assert.deepEqual(f.saved().clock.result, { kind: "disconnect", loser: seat, at: 60_600 });
        assert.equal(finalizations, 1);
        assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 1);
        await assert.rejects(f.recreate().alarm(), /synthetic cleanup failure/);
        assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, 1);
      });
    }
  }
});

test("T11/T17: confirmation queues the snapshot with no later storage operation", async (t) => {
  for (const seat of ["A", "B"] as const) {
    await t.test(seat, async (t) => {
      const f = fixture(t, true);
      const peer = seat === "A" ? "B" : "A";
      f.hand.clock.connections[seat].disconnectedAt = 100;
      f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 1_000, deadline: 61_000 };
      f.saveHand(f.hand);
      f.socket(peer);
      f.advance(500);
      assert.equal((await f.table.fetch(f.request(seat))).status, 200);
      const queued = f.events.lastIndexOf("snapshot queued");
      assert.notEqual(queued, -1);
      assert.deepEqual(f.events.slice(queued + 1), ["synchronous transaction committed"]);
      const ws = f.latestSocket(seat)!;
      assert.equal(JSON.parse(ws.messages[0]).type, "snapshot");
      assert.deepEqual(f.saved().clock.connections[seat], { generation: 2, disconnectedAt: null });
      f.advance(600);
      assert.equal((await f.recreate().fetch(f.recover(peer))).status, 204);
      assert.deepEqual(f.saved().clock.connections[seat], { generation: 2, disconnectedAt: null });
      assert.equal(f.saved().clock.result, null);
    });
  }
});

test("T11/T22: failed socket confirmation preserves pending recovery", async (t) => {
  for (const seat of ["A", "B"] as const) {
    for (const failure of [
      "accept",
      "attachment",
      "transaction",
      "sql",
      "send",
      "gate",
      "sync",
    ] as const) {
      for (const notification of ["none", "close", "error"] as const) {
        await t.test(`${seat}, ${failure}, ${notification}`, async (t) => {
          const f = fixture(t, true);
          const peer = seat === "A" ? "B" : "A";
          f.hand.clock.connections[seat].disconnectedAt = 100;
          f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 1_000, deadline: 61_000 };
          f.saveHand(f.hand);
          f.socket(peer);
          f.advance(500);
          f.faults.blockWritesAfterFailure = true;
          if (failure === "accept") f.faults.acceptError = true;
          if (failure === "attachment") f.faults.attachmentError = true;
          if (failure === "transaction") f.faults.syncTransactions.add(1);
          if (failure === "sql") f.faults.sqlError = true;
          if (failure === "send") f.faults.sendError = true;
          if (failure === "gate") f.faults.outputGateError = true;
          if (failure === "sync") {
            f.faults.syncs.add(1);
            f.faults.blockWritesAfterSyncLoss = true;
          }
          assert.equal((await f.table.fetch(f.request(seat))).status, 503);
          const attempted = f.latestSocket(seat);
          if (attempted) {
            assert.equal(attempted.readyState, 3);
            assert.deepEqual(attempted.messages, []);
          }
          assert.deepEqual(f.saved().clock.connections[seat], {
            generation: 2,
            disconnectedAt: null,
            resumePending: true,
          });
          f.advance(600);
          f.faults.includeClosed = true;
          if (attempted && notification !== "none") {
            try {
              if (notification === "close") await f.recreate().webSocketClose(attempted);
              else await f.recreate().webSocketError(attempted);
            } catch {
              // All later writes are unavailable until recovery.
            }
            assert.equal(f.saved().clock.result, null);
          }
          f.faults.allWrites = false;
          f.faults.acceptError = false;
          f.faults.attachmentError = false;
          f.faults.sendError = false;
          f.faults.sqlError = false;
          f.faults.outputGateError = false;
          assert.equal((await f.recreate().fetch(f.recover(peer))).status, 204);
          assert.deepEqual(f.saved().clock.connections[seat], {
            generation: 2,
            disconnectedAt: 500,
            failedResume: true,
          });
          f.advance(60_500);
          await assert.rejects(f.recreate().alarm(), /synthetic cleanup failure/);
          assert.deepEqual(f.saved().clock.result, {
            kind: "invalid",
            reason: "serviceFailure",
            at: 60_500,
          });
          assert.equal(finalizations, 0);
          assert.equal(
            f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n,
            0,
          );
        });
      }
    }
  }
});

test("T11/T22: lost generation sync without a socket is protected after recreation", async (t) => {
  const f = fixture(t, true);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 59_000, deadline: 119_000 };
  f.saveHand(f.hand);
  f.socket("B");
  f.advance(59_000);
  f.faults.syncs.add(1);
  f.faults.transactions.add(2);
  assert.equal((await f.table.fetch(f.request("A"))).status, 503);
  assert.equal(f.saved().clock.connections.A.generation, 2);
  assert.equal(f.saved().clock.connections.A.disconnectedAt, null);
  assert.equal((await f.recreate().fetch(f.recover("B"))).status, 204);
  assert.deepEqual(f.saved().clock.connections.A, {
    generation: 2,
    disconnectedAt: 59_000,
    failedResume: true,
  });
  f.advance(119_000);
  await assert.rejects(f.recreate().alarm(), /synthetic cleanup failure/);
  assert.deepEqual(f.saved().clock.result, {
    kind: "invalid",
    reason: "serviceFailure",
    at: 119_000,
  });
  assert.equal(finalizations, 0);
});

test("T23: both missing for ten seconds remains invalid even with a receipt", async (t) => {
  const f = fixture(t, true);
  f.hand.clock.connections.A.disconnectedAt = 100;
  f.hand.clock.connections.B.disconnectedAt = 58_900;
  f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 10_000, deadline: 70_000 };
  f.saveHand(f.hand);
  f.advance(59_000);
  f.faults.allWrites = true;
  assert.equal((await f.table.fetch(f.request("A"))).status, 503);
  f.faults.allWrites = false;
  f.advance(68_900);
  await assert.rejects(f.recreate().alarm(), /synthetic cleanup failure/);
  assert.deepEqual(f.saved().clock.result, { kind: "invalid", reason: "bothMissing", at: 68_900 });
  assert.equal(finalizations, 0);
});

test("T11/T22: an already completed match keeps its result", async (t) => {
  const f = fixture(t);
  const finished: Hand = {
    kind: "cancelled",
    handId: f.hand.handId,
    startedAt: f.hand.startedAt,
    match: f.hand.match,
    version: f.hand.version,
    clock: {
      ...f.hand.clock,
      decision: null,
      result: { kind: "surrender", loser: "B", at: 200 },
    },
    points: [100_000, 100_000],
    deposits: 0,
    accepted: [],
  };
  f.saveHand(finished);
  f.advance(59_000);
  assert.equal((await f.table.fetch(f.request("A"))).status, 200);
  assert.deepEqual(f.saved(), finished);
  assert.equal(f.transactionCount(), 0);
});

const absenceCases = (["public", "restricted"] as const).flatMap((mode) =>
  (["A", "B"] as const).map((seat) => ({
    mode,
    seat,
    peer: seat === "A" ? ("B" as const) : ("A" as const),
    name: `${mode}, ${seat}`,
  })),
);
type AbsenceCase = (typeof absenceCases)[number];

// 500での切断は起きたが、卓の保存に失敗して巡回もまだ来ていない状態を作る。
async function lostClose(t: TestContext, { mode, seat, peer }: AbsenceCase) {
  const f = fixture(t, mode === "public" ? true : mode);
  f.hand.clock.decision = { ...f.hand.clock.decision!, openedAt: 11_000, deadline: 71_000 };
  f.saveHand(f.hand);
  const other = f.socket(peer);
  const ws = f.socket(seat);
  f.advance(500);
  f.faults.allWrites = true;
  ws.close();
  await assert.rejects(f.table.webSocketClose(ws), /synthetic transaction failure/);
  assert.equal(f.saved().clock.connections[seat].disconnectedAt, null);
  f.faults.allWrites = false;
  return { ...f, other };
}
type AbsenceFixture = Awaited<ReturnType<typeof lostClose>>;

async function settleAt(f: AbsenceFixture, at: number, run: () => Promise<unknown>) {
  f.advance(at);
  try {
    await run();
  } catch (error) {
    assert.match(String(error), /synthetic cleanup failure/);
  }
}

function assertResult(f: AbsenceFixture, result: Hand["clock"]["result"]) {
  assert.deepEqual(f.saved().clock.result, result);
  const losses = result?.kind === "disconnect" ? 1 : 0;
  assert.equal(finalizations, losses);
  assert.equal(f.accountDb!.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n, losses);
}
const interrupted = (at: number) => ({ kind: "invalid", reason: "serviceFailure", at }) as const;

test("T11/T22/T23: a close lost by the table keeps its first observed time", async (t) => {
  for (const item of absenceCases) {
    const { seat, peer } = item;
    for (const patrol of [false, true]) {
      await t.test(`${item.name}, patrol ${patrol}`, async (t) => {
        const prepare = async () => {
          finalizations = 0;
          const f = await lostClose(t, item);
          if (patrol) {
            f.advance(900);
            assert.equal((await f.recreate().fetch(f.recover(peer))).status, 204);
            assert.equal(f.saved().clock.connections[seat].disconnectedAt, 500);
          }
          return f;
        };
        await t.test("resume before the deadline", async () => {
          const f = await prepare();
          f.advance(59_000);
          assert.equal((await f.recreate().fetch(f.request(seat))).status, 200);
          assert.equal(f.saved().clock.connections[seat].disconnectedAt, null);
          assertResult(f, null);
        });
        await t.test("resume after the deadline", async () => {
          const f = await prepare();
          await settleAt(f, 60_600, () => f.recreate().fetch(f.request(seat)));
          assertResult(f, { kind: "disconnect", loser: seat, at: 60_500 });
        });
        await t.test("deadline", async () => {
          const f = await prepare();
          await settleAt(f, 60_500, () => f.recreate().alarm());
          assertResult(f, { kind: "disconnect", loser: seat, at: 60_500 });
        });
      });
    }
  }
});

test("T11/T22/T23: a peer close is judged against the corrected deadline", async (t) => {
  for (const item of absenceCases) {
    const { seat } = item;
    for (const at of [60_499, 60_500, 60_501]) {
      await t.test(`${item.name}, ${at}`, async (t) => {
        const f = await lostClose(t, item);
        f.other.close();
        await settleAt(f, at, () => f.recreate().webSocketClose(f.other));
        if (at < 60_500) {
          assertResult(f, null);
          await settleAt(f, 70_499, () => f.recreate().alarm());
          assertResult(f, { kind: "invalid", reason: "bothMissing", at: 70_499 });
        } else assertResult(f, { kind: "disconnect", loser: seat, at: 60_500 });
      });
    }
    await t.test(`${item.name}, peer found by patrol`, async (t) => {
      const f = await lostClose(t, item);
      f.other.close();
      await settleAt(f, 60_501, () => f.recreate().alarm());
      assert.equal(f.saved().clock.result?.kind, "invalid");
      assert.equal(finalizations, 0);
    });
  }
});

test("T11/T22/T23: a receipt accepted against another clock voids the match", async (t) => {
  for (const item of absenceCases) {
    const { seat, peer } = item;
    for (const first of [500, 850]) {
      await t.test(`${item.name}, ${first}`, async (t) => {
        const f = await lostClose(t, item);
        const { playerId, reservationId } = f.member(seat);
        f.accountDb!.prepare("UPDATE absence_observations SET observed_at = ?").run(first);
        const hand = f.saved();
        hand.clock.connections[seat].disconnectedAt = 900;
        f.saveHand(hand);
        assert.equal(
          await admitReceipt(sqlite(f.accountDb!), {
            playerId,
            reservationId,
            roomId: "room",
            seat,
            matchId: "match",
            generation: 1,
            sessionId: `session-${seat}`,
            sessionGeneration: 1,
            disconnectedAt: 900,
            receivedAt: 60_600,
          }),
          true,
        );
        await settleAt(f, 60_700, () => f.recreate().fetch(f.recover(peer)));
        assertResult(f, interrupted(Math.min(first + 60_000, 60_700)));
      });
    }
  }
});

test("T11/T22/T23: an accepted resume survives consecutive table save failures", async (t) => {
  for (const item of absenceCases) {
    const { seat } = item;
    await t.test(item.name, async (t) => {
      const f = await lostClose(t, item);
      f.advance(59_000);
      f.faults.allWrites = true;
      assert.equal((await f.recreate().fetch(f.request(seat))).status, 503);
      f.faults.allWrites = false;
      const receipt = f
        .accountDb!.prepare("SELECT disconnected_at, received_at FROM resume_receipts")
        .get()!;
      assert.deepEqual({ ...receipt }, { disconnected_at: 500, received_at: 59_000 });
      await settleAt(f, 61_000, () => f.recreate().alarm());
      assertResult(f, interrupted(60_500));
    });
  }
});

test("T11/T22/T23: an unavailable absence store never decides a loss early", async (t) => {
  for (const item of absenceCases) {
    const { mode, seat, peer } = item;
    await t.test(`${item.name}, lost response`, async (t) => {
      const f = fixture(t, mode === "public" ? true : mode);
      f.socket(peer);
      const ws = f.socket(seat);
      f.advance(500);
      f.faults.loseAbsenceResponse = true;
      f.faults.allWrites = true;
      ws.close();
      await assert.rejects(f.table.webSocketClose(ws), /synthetic transaction failure/);
      f.faults.allWrites = false;
      f.advance(900);
      assert.equal((await f.recreate().fetch(f.recover(peer))).status, 204);
      assert.equal(f.saved().clock.connections[seat].disconnectedAt, 500);
    });
    await t.test(`${item.name}, failed write`, async (t) => {
      const f = fixture(t, mode === "public" ? true : mode);
      f.socket(peer);
      const ws = f.socket(seat);
      f.advance(500);
      f.faults.absenceWriteError = true;
      ws.close();
      await f.table.webSocketClose(ws);
      assert.equal(f.saved().clock.connections[seat].disconnectedAt, 500);
    });
    await t.test(`${item.name}, failed read`, async (t) => {
      const f = await lostClose(t, item);
      f.faults.absenceReadError = true;
      f.advance(900);
      assert.equal((await f.recreate().fetch(f.recover(peer))).status, 204);
      assert.equal(f.saved().clock.connections[seat].disconnectedAt, 900);
      f.advance(59_000);
      assert.equal((await f.recreate().fetch(f.request(seat))).status, 503);
      f.advance(60_900);
      await assert.rejects(f.recreate().alarm(), /Unchecked disconnect time/);
      assertResult(f, null);
      f.faults.absenceReadError = false;
      await settleAt(f, 61_000, () => f.recreate().alarm());
      assertResult(f, { kind: "disconnect", loser: seat, at: 60_500 });
    });
  }
});

test("T22/T29: absence evidence is read once per disconnect and never while both seats are connected", async (t) => {
  for (const item of absenceCases) {
    const { mode, seat, peer } = item;
    await t.test(item.name, async (t) => {
      const f = fixture(t, mode === "public" ? true : mode);
      const other = f.socket(peer);
      const ws = f.socket(seat);
      f.advance(500);
      for (let i = 0; i < 3; i++) await f.table.webSocketMessage(other, "{}");
      const { faults } = f;
      assert.deepEqual(
        [faults.absenceReads, faults.absenceWrites, faults.receiptStatements],
        [0, 0, 0],
      );
      ws.close();
      await f.table.webSocketClose(ws);
      f.advance(600);
      for (let i = 0; i < 3; i++) await f.table.webSocketMessage(other, "{}");
      assert.deepEqual(
        [faults.absenceReads, faults.absenceWrites, faults.receiptStatements],
        [1, 1, 0],
      );
    });
  }
});

test("T11/T22/T23: a corrected clock decides a crossed resume that the table could not save", async (t) => {
  for (const item of absenceCases) {
    const { seat, peer } = item;
    for (const patrol of [false, true]) {
      for (const times of [[59_000], [59_000, 60_600]]) {
        await t.test(`${item.name}, patrol ${patrol}, ${times.join("/")}`, async (t) => {
          const f = await lostClose(t, item);
          if (patrol) {
            f.advance(900);
            assert.equal((await f.recreate().fetch(f.recover(peer))).status, 204);
          }
          f.advance(55_100);
          f.other.close();
          await f.recreate().webSocketClose(f.other);
          assert.equal(f.saved().clock.connections[seat].disconnectedAt, 500);
          assert.equal(f.saved().clock.connections[peer].disconnectedAt, 55_100);
          f.faults.allWrites = true;
          for (const at of times) {
            f.advance(at);
            assert.equal((await f.recreate().fetch(f.request(peer))).status, 503);
          }
          f.faults.allWrites = false;
          await settleAt(f, 60_701, () => f.recreate().fetch(f.request(peer)));
          assertResult(f, {
            kind: "disconnect",
            loser: seat,
            at: times.length === 2 ? 60_600 : 60_701,
          });
        });
      }
    }
  }
});
