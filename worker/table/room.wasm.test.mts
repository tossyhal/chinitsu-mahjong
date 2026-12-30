import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Replay, RoundState } from "../../engine-wasm/src/bridge.ts";
import { adjudicate, createClock } from "./deadlines.ts";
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
const player = { concealed: [0], drawn: 1, river: [], melds: [], riichi: null };
const initial: RoundState = {
  status: "ongoing",
  inventory_valid: true,
  phase: { kind: "discard", seat: 0, forbidden: Array(9).fill(false) },
  players: [player, player],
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
Reflect.set(globalThis, engineKey, () => {
  engines++;
  return {
    run(replay: Replay) {
      calls.push(structuredClone(replay));
      if (calls.length === 1) throw new Error("synthetic replay failure");
      return replay.actions.length ? afterDiscard : initial;
    },
    finalize() {
      throw new Error("unexpected settlement");
    },
  };
});
const { GameTable } = await import(new URL("./room.ts", import.meta.url).href);
hooks.deregister();

test("T11/T22: failed initial socket reconciliation is not retried in the same fetch", async (t) => {
  const nativeResponse = globalThis.Response;
  const nativeDateNow = Date.now;
  const originalPair = Reflect.getOwnPropertyDescriptor(globalThis, "WebSocketPair");
  globalThis.Response = class extends nativeResponse {
    constructor(body: BodyInit | null = null, init: ResponseInit = {}) {
      super(body, init.status === 101 ? { ...init, status: 200 } : init);
    }
  };
  Reflect.set(
    globalThis,
    "WebSocketPair",
    class {
      0 = {};
      1 = {};
    },
  );
  Date.now = () => 60_100;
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
  const storage = {
    kv: { get: () => room },
    sql: {
      exec(query: string, ...bindings: (string | number)[]) {
        const statement = db.prepare(query);
        if (statement.columns().length) {
          const rows = statement.all(...bindings);
          return { rowsWritten: 0, toArray: () => rows };
        }
        const { changes } = statement.run(...bindings);
        return { rowsWritten: Number(changes), toArray: () => [] };
      },
    },
    sync: async () => {},
    transaction: async <T,>(run: () => Promise<T>) => run(),
    transactionSync: <T,>(run: () => T) => run(),
    getAlarm: async () => null,
    setAlarm: async () => {},
  };
  const ctx = {
    storage,
    getWebSockets: () => [],
    blockConcurrencyWhile: <T,>(run: () => Promise<T>) => run(),
  };
  const env = { DB: { prepare: () => ({ bind: () => ({ first: async () => ({}) }) }) } };
  const table = new GameTable(ctx, env);
  const response = await table.fetch(
    new Request("https://table.invalid/socket", {
      headers: {
        Upgrade: "websocket",
        "X-Table-Access": JSON.stringify({
          seat: "A",
          playerId: member.playerId,
          reservationId: member.reservationId,
          sessionId: "session",
          sessionGeneration: 1,
          expiresAt: 100_000,
          previous: 1,
        }),
      },
    }),
  );
  const row = db.prepare("SELECT snapshot FROM current_hand WHERE id = 1").get()!;
  const saved = JSON.parse(row.snapshot as string) as Hand;

  assert.equal(response.status, 503);
  assert.equal(
    calls.length,
    1,
    `replays=${calls.length}, engines=${engines}, repeatedInput=${JSON.stringify(calls[0]) === JSON.stringify(calls[1])}, savedVersion=${saved.version}`,
  );
  assert.deepEqual(saved, hand);
});
