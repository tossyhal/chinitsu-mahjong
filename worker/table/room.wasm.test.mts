import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { Replay, RoundState } from "../../engine-wasm/src/bridge.ts";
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
let failFirstReplay = false;
const createEngine = () => {
  engines++;
  return {
    run(replay: Replay) {
      calls.push(structuredClone(replay));
      if (failFirstReplay && calls.length === 1) throw new Error("synthetic replay failure");
      return replay.actions.length ? afterDiscard : initial;
    },
    finalize(points: [number, number]) {
      if (failFirstReplay) throw new Error("unexpected settlement");
      return { points, bankrupt: null };
    },
  };
};
Reflect.set(globalThis, engineKey, createEngine);
const { GameTable } = await import(new URL("./room.ts", import.meta.url).href);
hooks.deregister();

function fixture(t: TestContext) {
  calls.length = 0;
  engines = 0;
  failFirstReplay = false;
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
    link?: object;
    accept() {}
    send(_message: string) {}
    close() {
      this.readyState = 3;
    }
    serializeAttachment(link: object) {
      this.link = structuredClone(link);
    }
    deserializeAttachment() {
      return this.link!;
    }
  }
  Reflect.set(
    globalThis,
    "WebSocketPair",
    class {
      0 = new Socket();
      1 = new Socket();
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
  };
  let transactions = 0;
  let syncs = 0;
  let failLoad = false;
  const storage = {
    kv: { get: () => room },
    sql: {
      exec(query: string, ...bindings: (string | number)[]) {
        if (failLoad && query.startsWith("SELECT format, rules, snapshot")) {
          failLoad = false;
          faults.loadFailed = true;
          throw new Error("synthetic load failure");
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
      if (faults.syncs.has(++syncs)) throw new Error("synthetic sync response loss");
    },
    transaction: async <T,>(run: () => Promise<T>) => {
      if (faults.transactions.has(++transactions)) {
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
    transactionSync: <T,>(run: () => T) => run(),
    getAlarm: async () => null,
    setAlarm: async () => {},
  };
  const sockets: { seat: Seat; socket: Socket }[] = [];
  const ctx = {
    storage,
    getWebSockets: (seat?: Seat) =>
      sockets
        .filter((item) => (!seat || item.seat === seat) && item.socket.readyState === 1)
        .map((item) => item.socket),
    acceptWebSocket: (socket: Socket, [seat]: [Seat]) => sockets.push({ seat, socket }),
    blockConcurrencyWhile: <T,>(run: () => Promise<T>) => run(),
  };
  const env = {
    DB: { prepare: () => ({ bind: () => ({ first: async () => (faults.inactive ? null : {}) }) }) },
  };
  const table = new GameTable(ctx, env);
  function request(seat: Seat, previous = 1, overrides = {}) {
    return new Request("https://table.invalid/socket", {
      headers: {
        Upgrade: "websocket",
        "X-Table-Access": JSON.stringify({
          seat,
          playerId: room.lobby.members[seat].playerId,
          reservationId: room.lobby.members[seat].reservationId,
          sessionId: "session",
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
  function socket(seat: Seat) {
    const ws = new Socket();
    ws.serializeAttachment({
      seat,
      playerId: room.lobby.members[seat].playerId,
      reservationId: room.lobby.members[seat].reservationId,
      sessionId: "session",
      sessionGeneration: 1,
      expiresAt: 200_000,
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
    request,
    saved,
    saveHand,
    socket,
    faults,
    advance: (at: number) => (now = at),
    transactionCount: () => transactions,
  };
}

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
