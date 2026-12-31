import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createRoundEngine } from "../../engine-wasm/src/bridge.ts";
import { createClock, type Seat } from "./deadlines.ts";
import { createHandFlow, type Hand, type HandStore } from "./hand.ts";
import type { Action } from "./receipts.ts";

const module = new WebAssembly.Module(
  readFileSync(
    new URL(
      "../../engine-wasm/target/wasm32-unknown-unknown/release/chinitsu_engine_wasm.wasm",
      import.meta.url,
    ),
  ),
);
const engine = createRoundEngine(module);
const A = "1112345678999",
  B = "1122344567899",
  C = "1223344667778",
  D = "1223334455668";
const tileIds = Array.from({ length: 36 }, (_, i) => (i + 100).toString(16).padStart(32, "f"));

// 対照する2局で同じ手牌の実牌IDも揃えるため、席ごとに逆側から割り当てる。
function deal(first: string, second: string, wall: string) {
  const remaining = Array.from({ length: 36 }, (_, i) => i);
  function take(digits: string, last = false) {
    return Array.from(digits, (digit) => {
      const match = (id: number) => Math.floor(id / 4) + 1 === Number(digit);
      const index = last ? remaining.findLastIndex(match) : remaining.findIndex(match);
      assert.notEqual(index, -1);
      return remaining.splice(index, 1)[0];
    });
  }
  return { order: [...take(first), ...take(second, true), ...take(wall), ...remaining], tileIds };
}

function memoryStore(writes: Hand[], overrides: Partial<HandStore> = {}): HandStore {
  function record(next: Hand): undefined {
    writes.push(JSON.parse(JSON.stringify(next)));
  }
  return { save: async (next) => record(next), prepareOpen: async () => record, ...overrides };
}

function table() {
  const writes: Hand[] = [];
  let time = 100;
  const advances: { intervalId: number; at: number }[] = [];
  function reserveNext(intervalId: number, at: number) {
    advances.push({ intervalId, at });
  }
  const flow = createHandFlow(engine, memoryStore(writes), () => time, reserveNext);
  function current() {
    return structuredClone(writes.at(-1)!);
  }
  async function start(
    first: string,
    second: string,
    wall: string,
    opening: {
      mode?: "deathmatch" | "east" | "half";
      handNumber?: number;
      points?: [number, number];
      deposits?: number;
      honba?: number;
    } = {},
  ) {
    await flow.start(
      createClock("match", { A: 1, B: 1 }),
      { handId: "hand", dealer: "A", points: [100000, 100000], deposits: 0, honba: 0, ...opening },
      deal(first, second, wall),
    );
  }
  function view(seat: Seat) {
    return flow.view(current(), seat);
  }
  function input(seat: Seat, type: Action["type"], ranks: number[] = []) {
    const { matchId, handId, version, decision, board } = view(seat);
    assert.ok(decision);
    let tileIds: string[] = [];
    if (ranks.length || type === "discard" || type === "reach") {
      assert.equal(board.status, "ongoing");
      const available = [...board.hand.concealed, ...(board.hand.drawn ? [board.hand.drawn] : [])];
      tileIds =
        ranks.length === 0
          ? [board.hand.drawn!.id]
          : ranks.map((rank) => {
              const index = available.findIndex((t) => t.rank === rank);
              assert.ok(index >= 0);
              return available.splice(index, 1)[0].id;
            });
    }
    return {
      matchId,
      handId,
      version,
      receiptId: decision.receiptId,
      operationId: `op${version}-${type}`,
      action: type === "addedKan" ? { type, ponId: "0" } : { type },
      tileIds,
    };
  }
  async function send(seat: Seat, type: Action["type"], ranks?: number[]) {
    const result = await flow.receive(
      current(),
      time,
      { seat, generation: 1 },
      input(seat, type, ranks),
    );
    assert.equal(result, "accepted");
  }
  return {
    flow,
    current,
    writes,
    advances,
    reserveNext,
    start,
    view,
    input,
    send,
    presence(at: number, seat: Seat, type: "disconnect" | "reconnect", generation = 1) {
      time = at;
      return flow.presence(current(), at, { seat, generation }, type);
    },
    setTime: (now: number) => {
      time = now;
    },
  };
}

function sharedDecision(
  t: ReturnType<typeof table>,
  seat: Seat,
  phase: "declaration" | "interval",
) {
  const decision = t.view(seat).decision;
  assert.ok(decision);
  assert.equal(decision.phase, phase);
  assert.equal(decision.seat, seat);
  assert.ok("submitted" in decision && typeof decision.submitted === "boolean");
  return decision;
}

function intervalDecision(t: ReturnType<typeof table>, seat: Seat) {
  const decision = sharedDecision(t, seat, "interval");
  assert.ok(
    "drawOfferedBy" in decision &&
      (decision.drawOfferedBy === null ||
        decision.drawOfferedBy === "A" ||
        decision.drawOfferedBy === "B"),
  );
  assert.ok("canOfferDraw" in decision && typeof decision.canOfferDraw === "boolean");
  assert.ok("canAcceptDraw" in decision && typeof decision.canAcceptDraw === "boolean");
  return decision;
}

async function lastDiscard(t: ReturnType<typeof table>, reach: readonly Seat[] = []) {
  for (let i = 0; i < 10; i++) {
    const seat = i % 2 === 0 ? "A" : "B";
    const other = seat === "A" ? "B" : "A";
    await t.send(seat, i < 2 && reach.includes(seat) ? "reach" : "discard");
    assert.equal(t.view(other).decision?.phase, i === 9 ? "lastDiscard" : "response");
    if (i < 9) await t.send(other, "draw");
  }
}

async function exhaust(t: ReturnType<typeof table>, reach: readonly Seat[] = []) {
  await lastDiscard(t, reach);
  await t.send("A", "pass");
}

test("synchronous opened views reuse only the matching replay", async () => {
  let runs = 0;
  let saved: Hand | undefined;
  let notify: (opened: Hand) => void = () => {};
  const store: HandStore = {
    save: async (hand) => {
      saved = structuredClone(hand);
    },
    prepareOpen: async () => (hand) => {
      saved = hand;
      notify(hand);
      return undefined;
    },
  };
  const flow = createHandFlow(
    {
      ...engine,
      run: (request) => {
        runs++;
        return engine.run(request);
      },
    },
    store,
    () => 100,
  );
  await flow.start(
    createClock("match", { A: 1, B: 1 }),
    { handId: "hand", dealer: "A", points: [100000, 100000], deposits: 0, honba: 0 },
    deal(A, D, "2456777889"),
  );
  const initial = structuredClone(saved!);
  const first = flow.view(initial, "A");
  assert.equal(first.board.status, "ongoing");
  assert.ok(first.board.hand.drawn);
  assert.ok(first.decision);
  const request = {
    matchId: first.matchId,
    handId: first.handId,
    version: first.version,
    receiptId: first.decision.receiptId,
    operationId: "discard",
    action: { type: "discard" },
    tileIds: [first.board.hand.drawn.id],
  };

  let opened: Hand | undefined;
  let aSnapshot: ReturnType<typeof flow.view> | undefined;
  let bSnapshot: ReturnType<typeof flow.view> | undefined;
  let runsAfterBoth = 0;
  let cloneRuns = 0;
  notify = (hand) => {
    opened = hand;
    const a = flow.view(hand, "A");
    const b = flow.view(hand, "B");
    runsAfterBoth = runs;
    assert.equal(a.board.status, "ongoing");
    assert.equal(b.board.status, "ongoing");
    assert.equal(a.board.seat, "A");
    assert.equal(b.board.seat, "B");
    assert.notStrictEqual(a.board, b.board);
    assert.notStrictEqual(a.board.players, b.board.players);
    assert.notStrictEqual(a.decision, b.decision);
    const bIds = new Set([
      ...b.board.hand.concealed.map((tile) => tile.id),
      ...(b.board.hand.drawn ? [b.board.hand.drawn.id] : []),
    ]);
    for (const tile of a.board.hand.concealed) assert.equal(bIds.has(tile.id), false);
    if (a.board.hand.drawn) assert.equal(bIds.has(a.board.hand.drawn.id), false);
    aSnapshot = structuredClone(a);
    bSnapshot = structuredClone(b);

    const beforeClone = runs;
    assert.deepEqual(flow.view(structuredClone(hand), "A"), aSnapshot);
    cloneRuns = runs - beforeClone;

    const decision = hand.clock.decision;
    assert.ok(decision);
    decision.version++;
    assert.throws(() => flow.view(hand, "A"), /Hand decision mismatch/);
    decision.version--;
    hand.version++;
    decision.version++;
    assert.throws(() => flow.view(hand, "A"), /Hand version mismatch/);
    hand.version--;
    decision.version--;
    assert.ok("replay" in hand);
    const ids = hand.tileIds;
    hand.tileIds = [];
    assert.throws(() => flow.view(hand, "A"), /Invalid tile ID mapping/);
    hand.tileIds = ids;

    a.board.players.A.points = 1;
    a.board.hand.concealed.pop();
    assert.ok(a.decision);
    a.decision.deadline = 0;
    assert.deepEqual(b, bSnapshot);
    assert.deepEqual(flow.view(hand, "B"), bSnapshot);
  };
  const before = runs;
  assert.equal(await flow.receive(initial, 100, { seat: "A", generation: 1 }, request), "accepted");
  assert.equal(runsAfterBoth - before, 2);
  assert.equal(cloneRuns, 1);
  assert.ok(opened);
  const afterNotification = runs;
  assert.deepEqual(flow.view(opened, "A"), aSnapshot);
  assert.equal(runs - afterNotification, 1);
  const later = flow.view(opened, "B");
  assert.deepEqual(later, bSnapshot);
  assert.equal(runs - afterNotification, 2);
  assert.ok(later.decision);
  notify = () => {};
  const beforeNextEvent = runs;
  assert.equal(
    await flow.receive(
      opened,
      100,
      { seat: "B", generation: 1 },
      {
        matchId: later.matchId,
        handId: later.handId,
        version: later.version,
        receiptId: later.decision.receiptId,
        operationId: "draw",
        action: { type: "draw" },
        tileIds: [],
      },
    ),
    "accepted",
  );
  assert.equal(runs - beforeNextEvent, 2);
});

test("unpresented recovery replays once for both opened views", async () => {
  let runs = 0;
  let pending: Hand | undefined;
  let notify = false;
  let viewRuns = -1;
  const flow = createHandFlow(
    {
      ...engine,
      run: (request) => {
        runs++;
        return engine.run(request);
      },
    },
    {
      save: async (hand) => {
        pending = structuredClone(hand);
      },
      prepareOpen: async () => (hand) => {
        if (notify) {
          const beforeViews = runs;
          const a = flow.view(hand, "A");
          const b = flow.view(hand, "B");
          viewRuns = runs - beforeViews;
          assert.equal(a.board.seat, "A");
          assert.equal(b.board.seat, "B");
          assert.equal(a.board.status, "ongoing");
          assert.equal(b.board.status, "ongoing");
        }
        return undefined;
      },
    },
    () => 100,
  );
  await flow.start(
    createClock("match", { A: 1, B: 1 }),
    { handId: "hand", dealer: "A", points: [100000, 100000], deposits: 0, honba: 0 },
    deal(A, D, "2456777889"),
  );
  assert.ok(pending);
  notify = true;
  const beforeRecovery = runs;
  assert.equal(await flow.recover(pending), "opened");
  assert.equal(runs - beforeRecovery, 1);
  assert.equal(viewRuns, 0);
});

test("opened replay is discarded after a notification throws", async () => {
  let runs = 0;
  let opened: Hand | undefined;
  const failure = new Error("notification failed");
  let fail = false;
  const flow = createHandFlow(
    {
      ...engine,
      run: (request) => {
        runs++;
        return engine.run(request);
      },
    },
    {
      save: async () => {},
      prepareOpen: async () => (hand) => {
        opened = hand;
        if (fail) {
          flow.view(hand, "A");
          throw failure;
        }
        return undefined;
      },
    },
    () => 100,
  );
  await flow.start(
    createClock("match", { A: 1, B: 1 }),
    { handId: "hand", dealer: "A", points: [100000, 100000], deposits: 0, honba: 0 },
    deal(A, D, "2456777889"),
  );
  assert.ok(opened);
  const initial = structuredClone(opened);
  const first = flow.view(initial, "A");
  assert.equal(first.board.status, "ongoing");
  assert.ok(first.board.hand.drawn);
  assert.ok(first.decision);
  fail = true;
  await assert.rejects(
    flow.receive(
      initial,
      100,
      { seat: "A", generation: 1 },
      {
        matchId: first.matchId,
        handId: first.handId,
        version: first.version,
        receiptId: first.decision.receiptId,
        operationId: "discard",
        action: { type: "discard" },
        tileIds: [first.board.hand.drawn.id],
      },
    ),
    (error) => error === failure,
  );
  assert.ok(opened);
  const afterFailure = runs;
  flow.view(opened, "A");
  assert.equal(runs - afterFailure, 1);
});

test("T08 対局形式と局番号の既定値を両席へ表示", async () => {
  const t = table();
  await t.start(A, D, "2456777889");
  for (const seat of ["A", "B"] as const) {
    assert.equal(t.view(seat).mode, "deathmatch");
    assert.equal(t.view(seat).handNumber, 1);
  }
});

test("T08/T17 最終打牌後の同時申告は相手に影響せず、親聴牌で連荘", async () => {
  const t = table();
  await t.start(A, D, "2456777889");
  await lastDiscard(t);
  const beforeLast = t.current();
  for (const type of ["draw", "chi"] as const) {
    const request = t.input("A", type, type === "chi" ? [3, 4] : []);
    assert.equal(
      await t.flow.receive(t.current(), 100, { seat: "A", generation: 1 }, request),
      "rejected",
    );
    assert.deepEqual(t.current(), beforeLast);
  }
  await t.send("A", "pass");
  const otherBefore = t.view("B");
  const first = t.input("A", "tenpai");
  const second = t.input("B", "noten");
  assert.equal(otherBefore.board.status, "draw_pending");
  const otherDecision = sharedDecision(t, "B", "declaration");
  assert.equal(otherDecision.submitted, false);
  assert.equal(otherDecision.deadline - otherDecision.openedAt, 10000);
  assert.equal(sharedDecision(t, "A", "declaration").receiptId, otherDecision.receiptId);
  await t.send("A", "tenpai");
  assert.deepEqual(t.view("B"), otherBefore);
  assert.equal(sharedDecision(t, "A", "declaration").submitted, true);
  assert.equal(
    await t.flow.receive(t.current(), 101, { seat: "A", generation: 1 }, first),
    "duplicate",
  );
  assert.equal(
    await t.flow.receive(t.current(), 101, { seat: "A", generation: 1 }, t.input("A", "noten")),
    "rejected",
  );
  assert.equal(await t.presence(102, "A", "reconnect"), "accepted");
  assert.equal(sharedDecision(t, "A", "declaration").submitted, true);
  assert.equal(
    await t.flow.receive(t.current(), 102, { seat: "A", generation: 1 }, first),
    "rejected",
  );
  assert.deepEqual(t.view("B"), otherBefore);
  t.setTime(103);
  assert.equal(
    await t.flow.receive(t.current(), 103, { seat: "B", generation: 1 }, second),
    "accepted",
  );

  const board = t.view("B").board;
  assert.equal(board.status, "draw_settled");
  assert.deepEqual(board.outcome, {
    kind: "draw",
    declared: { A: true, B: false },
    offenders: [],
    delta: { A: 3000, B: -3000 },
  });
  assert.deepEqual([board.players.A.points, board.players.B.points], [103000, 97000]);
  assert.equal("replay" in t.current(), false);
  assert.equal(JSON.stringify(t.current()).includes('"order"'), false);
  assert.equal(t.view("A").decision?.phase, "interval");
  const readyA = t.input("A", "nextHand");
  t.setTime(104);
  assert.equal(
    await t.flow.receive(t.current(), 104, { seat: "A", generation: 2 }, readyA),
    "accepted",
  );
  assert.equal(sharedDecision(t, "A", "interval").submitted, true);
  assert.equal(sharedDecision(t, "B", "interval").submitted, false);
  await t.send("B", "nextHand");
  const next = t.view("A");
  assert.notEqual(next.handId, "hand");
  assert.equal(next.mode, "deathmatch");
  assert.equal(next.handNumber, 1);
  assert.equal(next.board.status, "ongoing");
  assert.equal(next.board.dealer, "A");
  assert.equal(next.board.honba, 1);
  assert.equal(next.board.wallRemaining, 9);
  assert.deepEqual(next.reserveMs, { A: 40000, B: 40000 });
  assert.equal(
    await t.flow.receive(
      t.current(),
      105,
      { seat: "A", generation: 2 },
      { ...readyA, operationId: "old-hand" },
    ),
    "rejected",
  );
});

test("T11/T16/T20/T22 申告・局間・再局の保存直後に停止しても、再配牌も再精算もしない", async () => {
  const t = table();
  await t.start(B, D, "1567778899");
  await lastDiscard(t);
  const interrupted = createHandFlow(
    engine,
    memoryStore(t.writes, {
      prepareOpen: async () => {
        throw new Error("open interrupted");
      },
    }),
    () => 100,
    t.reserveNext,
  );
  async function resume(seat: Seat, type: "pass" | "tenpai" | "nextHand", at: number) {
    const input = t.input(seat, type);
    const old = t.current();
    await assert.rejects(
      interrupted.receive(old, at, { seat, generation: 1 }, input),
      /open interrupted/,
    );
    const saved = t.current();
    assert.equal(saved.clock.decision, null);
    assert.throws(() => t.view(seat));
    t.setTime(at + 500);
    assert.equal(await t.flow.recover(saved), "opened");
    const restored = t.current();
    assert.deepEqual({ ...restored, clock: saved.clock }, saved);
    assert.equal(restored.clock.decision?.openedAt, at + 500);
    assert.equal(await t.flow.recover(restored), "ignored");
    assert.equal(
      await t.flow.receive(restored, at + 501, { seat, generation: 1 }, input),
      type === "nextHand" ? "rejected" : "duplicate",
    );
    assert.deepEqual(t.current(), restored);
  }
  await resume("A", "pass", 100);
  await t.send("B", "tenpai");
  await resume("A", "tenpai", 605);
  assert.equal(t.view("A").board.players.A.points, 84000);
  assert.equal("replay" in t.current(), false);
  await t.send("B", "nextHand");
  assert.deepEqual(t.advances, []);
  const intervalId = t.current().clock.lastReceiptId;
  await resume("A", "nextHand", 1110);
  assert.deepEqual(t.advances, [{ intervalId, at: 1110 }]);
  const next = t.current();
  assert.equal(next.kind, "playing");
  assert.deepEqual(next.match.chombos, { A: 1, B: 1 });
  assert.notEqual(next.handId, "hand");
  assert.equal(next.startedAt, 100);
  assert.equal(next.clock.decision?.deadline, 61610);
});

test("T09/T16 申告・局間の遅延期限は未回答だけを処理し、新局を遡って失効させない", async () => {
  const t = table();
  await t.start(A, D, "2456777889");
  await exhaust(t);
  const old = t.input("A", "tenpai");
  const reserve = t.view("A").reserveMs;
  t.setTime(20000);
  assert.equal(await t.flow.alarm(t.current(), 20000), "timeout");
  const interval = t.view("B");
  assert.equal(interval.board.status, "draw_settled");
  assert.deepEqual(interval.board.outcome.declared, { A: false, B: false });
  assert.deepEqual(interval.reserveMs, reserve);
  assert.equal(interval.decision?.phase, "interval");
  assert.equal(interval.decision.openedAt, 20000);
  assert.equal(interval.decision.deadline, 40000);
  assert.equal(
    await t.flow.receive(t.current(), 20001, { seat: "A", generation: 1 }, old),
    "rejected",
  );
  t.setTime(60000);
  assert.equal(await t.flow.alarm(t.current(), 60000), "timeout");
  const next = t.view("B");
  assert.notEqual(next.handId, "hand");
  assert.equal(next.board.status, "ongoing");
  assert.equal(next.board.dealer, "B");
  assert.equal(next.handNumber, 2);
  assert.equal(next.board.honba, 1);
  assert.equal(next.decision?.openedAt, 60000);
  assert.equal(next.decision.deadline, 120000);
  assert.equal(await t.flow.alarm(t.current(), 60000), "ignored");
  assert.deepEqual(t.advances, [{ intervalId: interval.decision.receiptId, at: 60000 }]);
});

test("T09/T16 流局申告は期限直前まで有効、期限以降は未回答をノーテンにする", async () => {
  for (const at of [10099, 10100, 10101]) {
    const t = table();
    await t.start(A, D, "2456777889");
    await exhaust(t);
    await t.send("A", "tenpai");
    const request = t.input("B", "tenpai");
    t.setTime(at);
    const status = await t.flow.receive(t.current(), at, { seat: "B", generation: 1 }, request);
    assert.equal(status, at < 10100 ? "accepted" : "timeout");
    const board = t.view("A").board;
    assert.equal(board.status, "draw_settled");
    assert.deepEqual(board.outcome.declared, { A: true, B: at < 10100 });
    assert.deepEqual(board.outcome.offenders, at < 10100 ? ["B"] : []);
    assert.equal(await t.flow.alarm(t.current(), at), "ignored");
  }
});

test("T08 リーチ者は自動申告、両者リーチなら待たずに精算", async () => {
  for (const both of [false, true]) {
    const t = table();
    await t.start(A, C, "");
    await exhaust(t, both ? ["A", "B"] : ["A"]);
    if (!both) {
      assert.equal(sharedDecision(t, "A", "declaration").submitted, true);
      assert.equal(sharedDecision(t, "B", "declaration").submitted, false);
      await t.send("B", "noten");
    }
    const board = t.view("A").board;
    assert.equal(board.status, "draw_settled");
    assert.deepEqual(board.outcome.declared, { A: true, B: both });
    assert.deepEqual(board.outcome.offenders, []);
    assert.deepEqual(board.outcome.delta, both ? { A: -1000, B: -1000 } : { A: 2000, B: -3000 });
    assert.equal(board.deposits, both ? 2 : 1);
    assert.equal(t.view("A").decision?.phase, "interval");
  }
});

test("T20 旧版の両者リーチ流局は未提示の申告を開かず精算してから局間を復旧", async () => {
  const t = table();
  await t.start(A, C, "");
  await lastDiscard(t, ["A", "B"]);
  const old = t.current();
  assert.equal(old.kind, "playing");
  old.kind = "draw_pending";
  old.replay.actions = [...old.replay.actions, { seat: 0, kind: "pass" }];
  old.version++;
  old.clock.decision = null;
  const start = t.writes.length;
  assert.equal(await t.flow.recover(old), "opened");
  assert.equal(t.writes[start].kind, "settled");
  assert.equal(t.writes[start].clock.decision, null);
  assert.equal("replay" in t.writes[start], false);
  const view = t.view("A");
  assert.equal(view.decision?.phase, "interval");
  assert.equal(view.board.status, "draw_settled");
  assert.equal(view.board.deposits, 2);
  assert.deepEqual(view.board.outcome.declared, { A: true, B: true });
});

test("T08 両者虚偽は申告順によらず親から子へ差額16000点", async () => {
  for (const order of [
    ["A", "B"],
    ["B", "A"],
  ] as const) {
    const t = table();
    await t.start(B, D, "1567778899");
    await exhaust(t);
    await t.send(order[0], "tenpai");
    await t.send(order[1], "tenpai");
    const board = t.view("A").board;
    assert.equal(board.status, "draw_settled");
    assert.deepEqual(board.outcome, {
      kind: "draw",
      declared: { A: true, B: true },
      offenders: ["A", "B"],
      delta: { A: -16000, B: 16000 },
    });
    assert.deepEqual([board.players.A.points, board.players.B.points], [84000, 116000]);
    assert.equal(t.view("A").decision?.phase, "interval");
  }
});

test("T15 オーラスのチョンボ再局は聴牌止めより優先、0点は続行し負点は敗北", async () => {
  for (const childPoints of [100000, 32000, 31000]) {
    const t = table();
    await t.start(A, D, "2456777889", {
      mode: "east",
      handNumber: 2,
      points: [200000 - childPoints, childPoints],
      honba: 2,
    });
    await exhaust(t);
    await t.send("A", "tenpai");
    await t.send("B", "tenpai");
    const board = t.view("A").board;
    assert.equal(board.status, "draw_settled");
    assert.deepEqual(board.outcome.offenders, ["B"]);
    assert.deepEqual(board.outcome.delta, { A: 32000, B: -32000 });
    assert.deepEqual(
      [board.players.A.points, board.players.B.points],
      [232000 - childPoints, childPoints - 32000],
    );
    if (childPoints === 31000) {
      const result = t.flow.outcome(t.current());
      assert.equal(result.kind, "settled");
      assert.equal(result.loser, "B");
      assert.deepEqual(result.chombos, { A: 0, B: 1 });
    } else {
      assert.equal(t.current().clock.result, null);
      assert.equal(t.view("A").decision?.phase, "interval");
      await t.send("A", "nextHand");
      await t.send("B", "nextHand");
      const next = t.view("A");
      assert.notEqual(next.handId, "hand");
      assert.equal(next.handNumber, 2);
      assert.equal(next.board.dealer, "A");
      assert.equal(next.board.honba, 2);
      assert.equal(next.board.status, "ongoing");
    }
  }
});

test("T08 オーラス通常流局の終了・同点継続と供託折半をモード別に裁定", async () => {
  for (const [mode, number, points, deposits, declarations, ends] of [
    ["east", 2, [100000, 100000], 0, ["tenpai", "noten"], true],
    ["east", 2, [97000, 103000], 0, ["tenpai", "noten"], false],
    ["half", 4, [100000, 100000], 0, ["tenpai", "noten"], true],
    ["deathmatch", 2, [100000, 100000], 0, ["tenpai", "noten"], false],
    ["east", 2, [99000, 99000], 2, ["noten", "noten"], true],
  ] as const) {
    const t = table();
    await t.start(A, D, "2456777889", { mode, handNumber: number, points: [...points], deposits });
    await exhaust(t);
    await t.send("A", declarations[0]);
    await t.send("B", declarations[1]);
    assert.equal(t.view("A").board.status, "draw_settled");
    assert.equal(t.current().clock.result?.kind, ends ? "settled" : undefined);
    if (ends) {
      const result = t.flow.outcome(t.current());
      assert.equal(result.kind, "settled");
      assert.equal(result.loser, deposits ? null : "B");
      if (deposits) assert.deepEqual(result.points, { A: 100000, B: 100000 });
    } else {
      assert.equal(t.view("A").decision?.phase, "interval");
    }
  }
});

test("T08/T09 局間の合意提案は受付を消費せず、期限直前のみ承認できる", async () => {
  for (const at of [20099, 20100, 20101]) {
    const t = table();
    await t.start(B, C, "5");
    await t.send("A", "tsumo");
    const initial = intervalDecision(t, "A");
    assert.equal(initial.canOfferDraw, true);
    assert.equal(initial.submitted, false);
    await t.send("A", "offerDraw");
    const offered = intervalDecision(t, "A");
    assert.equal(offered.receiptId, initial.receiptId);
    assert.equal(offered.deadline, initial.deadline);
    assert.equal(offered.submitted, false);
    assert.equal(offered.drawOfferedBy, "A");
    assert.equal(offered.canOfferDraw, false);
    assert.equal(offered.canAcceptDraw, false);
    assert.equal(intervalDecision(t, "B").canAcceptDraw, true);
    const repeat = { ...t.input("A", "offerDraw"), operationId: "second-offer" };
    assert.equal(
      await t.flow.receive(t.current(), 100, { seat: "A", generation: 1 }, repeat),
      "rejected",
    );
    const accept = t.input("B", "acceptDraw");
    t.setTime(at);
    const status = await t.flow.receive(t.current(), at, { seat: "B", generation: 1 }, accept);
    if (at === 20099) {
      assert.deepEqual(t.advances, []);
      assert.equal(status, "accepted");
      const result = t.flow.outcome(t.current());
      assert.equal(result.kind, "settled");
      assert.equal(result.loser, null);
      assert.deepEqual(result.points, { A: 52000, B: 148000 });
      assert.deepEqual(result.chombos, { A: 1, B: 0 });
    } else {
      assert.equal(status, "timeout");
      assert.deepEqual(t.advances, [{ intervalId: initial.receiptId, at }]);
      assert.equal(t.current().clock.result, null);
      assert.notEqual(t.view("A").handId, "hand");
      assert.equal(t.view("A").board.status, "ongoing");
    }
  }
});

test("T16/T22 局間期限後の復帰で次局へ進むときだけ予備を見直し、切断期限は変えない", async () => {
  for (const at of [60099, 60100]) {
    const t = table();
    await t.start(B, C, "5");
    await t.send("A", "tsumo");
    const intervalId = t.current().clock.lastReceiptId;
    await t.presence(100, "B", "disconnect");
    const result = await t.presence(at, "B", "reconnect");
    if (at < 60100) {
      assert.equal(result, "accepted");
      assert.deepEqual(t.advances, [{ intervalId, at }]);
      assert.equal(t.current().clock.decision?.openedAt, at);
    } else {
      assert.equal(result, "ended");
      assert.deepEqual(t.advances, []);
      assert.deepEqual(t.current().clock.result, { kind: "disconnect", loser: "B", at });
    }
  }
});

test("T16 オーラスの申告期限で先に対戦が終了したら後着の復帰は成立しない", async () => {
  const t = table();
  await t.start(A, D, "2456777889", { mode: "east", handNumber: 2 });
  await exhaust(t);
  await t.send("A", "tenpai");
  assert.equal(await t.presence(101, "B", "disconnect"), "accepted");
  assert.equal(await t.presence(10101, "B", "reconnect"), "ended");
  assert.deepEqual(t.current().clock.result, { kind: "settled", at: 10100 });
  assert.equal(t.current().clock.connections.B.generation, 1);
});

test("T08 合意提案後も次局へ進め、東風戦では提案できない", async () => {
  for (const mode of ["deathmatch", "east"] as const) {
    const t = table();
    await t.start(B, C, "5", { mode });
    await t.send("A", "tsumo");
    const decision = intervalDecision(t, "A");
    assert.equal(decision.canOfferDraw, mode === "deathmatch");
    if (mode === "deathmatch") await t.send("A", "offerDraw");
    else
      assert.equal(
        await t.flow.receive(
          t.current(),
          100,
          { seat: "A", generation: 1 },
          t.input("A", "offerDraw"),
        ),
        "rejected",
      );
    await t.send("A", "nextHand");
    await t.send("B", "nextHand");
    assert.notEqual(t.view("A").handId, "hand");
    assert.equal(t.view("A").board.status, "ongoing");
  }
});

test("T07 過去供託・本場はチョンボ再局へ繰り越し、当局リーチ棒は返却", async () => {
  const t = table();
  await t.start(A, C, "5", { points: [1000, 198000], deposits: 1, honba: 2 });
  await t.send("A", "reach");
  await t.send("B", "chi", [3, 6]);
  const board = t.view("A").board;
  assert.equal(board.status, "chombo");
  assert.equal(board.outcome.offender, "B");
  assert.deepEqual(
    [board.players.A.points, board.players.B.points, board.deposits],
    [33000, 166000, 1],
  );
  assert.equal("replay" in t.current(), false);
  await t.send("A", "nextHand");
  await t.send("B", "nextHand");
  const next = t.view("A");
  assert.notEqual(next.handId, "hand");
  assert.equal(next.handNumber, 1);
  assert.equal(next.board.dealer, "A");
  assert.equal(next.board.honba, 2);
  assert.equal(next.board.deposits, 1);
  assert.deepEqual([next.board.players.A.points, next.board.players.B.points], [33000, 166000]);
  const surrender = {
    type: "surrender",
    matchId: "match",
    handId: next.handId,
    version: next.version,
  };
  assert.equal(
    await t.flow.receive(t.current(), 101, { seat: "A", generation: 1 }, surrender),
    "ended",
  );
  const result = t.flow.outcome(t.current());
  assert.equal(result.kind, "surrender");
  assert.deepEqual(result.chombos, { A: 0, B: 1 });
  assert.deepEqual(result.points, { A: 33000, B: 167000 });
});

test("T01/T02 配牌から同じ5操作を通し、宣言前の相手向け表示と期限は同一、確定後だけ精算", async () => {
  const frames: string[][] = [];
  for (const [first, wall] of [
    [A, "6852345589"],
    [B, "6851355899"],
  ]) {
    const t = table();
    await t.start(first, C, wall);
    const initial = t.view("A").board;
    assert.deepEqual(
      [initial.players.A.handCount, initial.players.B.handCount, initial.wallRemaining],
      [14, 13, 9],
    );
    const before: string[] = [];
    for (const [seat, type] of [
      ["A", "discard"],
      ["B", "draw"],
      ["B", "discard"],
      ["A", "draw"],
      ["A", "tsumo"],
    ] as const) {
      const frame = t.view("B");
      assert.equal(
        frame.board.players.A.points + frame.board.players.B.points + frame.board.deposits * 1000,
        200000,
      );
      before.push(JSON.stringify(frame));
      await t.send(seat, type);
    }
    frames.push(before);
    for (const seat of ["A", "B"] as const) {
      const { board } = t.view(seat);
      assert.equal(sharedDecision(t, seat, "interval").submitted, false);
      assert.ok(board.status === "win_settled" || board.status === "chombo");
      assert.equal(board.outcome.delta.A, first === A ? 96000 : -48000);
      assert.equal(board.hands.A.length, 14);
    }
    assert(!JSON.stringify(t.current()).includes('"order"'));
    if (first === A) {
      await t.send("A", "nextHand");
      await t.send("B", "nextHand");
      const { matchId, handId, version } = t.view("B");
      assert.equal(
        await t.flow.receive(
          t.current(),
          101,
          { seat: "B", generation: 1 },
          {
            type: "surrender",
            matchId,
            handId,
            version,
          },
        ),
        "ended",
      );
      const result = t.flow.outcome(t.current());
      assert.equal(result.kind, "surrender");
      assert.deepEqual(result.wins, { A: 1, B: 0 });
      assert.deepEqual(result.chombos, { A: 0, B: 0 });
    }
  }
  assert.ok(frames[0].every((frame, i) => frame === frames[1][i]));
});

test("T03 同じロン入力で和了と誤ロンを精算し、確定後の再送は書き込まない", async () => {
  for (const child of [A, B]) {
    const t = table();
    await t.start(C, child, "5");
    await t.send("A", "discard");
    const request = t.input("B", "ron");
    await t.send("B", "ron");
    const { board } = t.view("B");
    assert.ok(board.status === "win_settled" || board.status === "chombo");
    assert.equal(board.outcome.delta.B, child === A ? 64000 : -32000);
    const count = t.writes.length;
    assert.equal(
      await t.flow.receive(t.current(), 101, { seat: "B", generation: 1 }, request),
      "duplicate",
    );
    assert.equal(t.writes.length, count);
    assert.equal(t.view("B").lastOperationId, request.operationId);
  }
});

test("T04 リーチの判定前にロンを裁定し、見送りと誤チーでは先にリーチを判定", async () => {
  for (const parent of [A, B])
    for (const child of [C, D])
      for (const action of ["ron", "draw", "chi"] as const) {
        const t = table();
        await t.start(parent, child, "5");
        await t.send("A", "reach");
        const pending = t.view("B").board;
        assert.equal(pending.deposits, 0);
        assert.equal(pending.players.A.riichi, null);
        await t.send("B", action, action === "chi" ? [3, 6] : []);
        const { board } = t.view("A");
        if (action === "draw" && parent === A) {
          assert.equal(board.status, "ongoing");
          assert.equal(board.players.A.riichi, "double");
          assert.equal(board.deposits, 1);
          assert.equal(board.wallRemaining, 8);
        } else {
          assert.ok(board.status === "win_settled" || board.status === "chombo");
          assert.equal(board.wallRemaining, 9);
          assert.equal(board.deposits, 0);
          const change =
            action === "ron" ? (child === C ? -12000 : 32000) : parent === A ? 32000 : -48000;
          assert.equal(board.outcome.delta.A, change);
          assert.equal(board.players.A.points, 100000 + change);
        }
      }
});

test("T01/T05/T19 四槓子の4回の嶺上取得は山の末尾から行い、4倍役満の飛びを一度だけ確定", async () => {
  const t = table();
  await t.start("2222333344446", "1111555577778", "6899998866");
  for (const [i, rank] of [2, 3, 4, 6].entries()) {
    const request = t.input("A", "closedKan", Array(4).fill(rank));
    const sender = { seat: "A", generation: 1 } as const;
    assert.equal(await t.flow.receive(t.current(), 100, sender, request), "accepted");
    const before = t.writes.length;
    assert.equal(await t.flow.receive(t.current(), 101, sender, request), "duplicate");
    assert.equal(t.writes.length, before);
    const mine = t.view("A").board;
    const other = t.view("B").board;
    assert.equal(mine.status, "ongoing");
    assert.equal(mine.hand.drawn?.rank, i < 2 ? 6 : 8);
    assert.equal(mine.wallRemaining, 8 - i);
    assert.deepEqual(other.players.A.melds[i], { kind: "closedKan", tiles: Array(4).fill(rank) });
    assert.equal(
      mine.players.A.handCount + 4 * (i + 1) + mine.players.B.handCount + mine.wallRemaining,
      36,
    );
  }
  await t.send("A", "tsumo");
  const board = t.view("B").board;
  assert.equal(board.status, "win_settled");
  assert.equal(board.outcome.scoring.kind, "yakuman");
  assert.equal(board.outcome.scoring.multiplier, 4);
  assert.deepEqual(board.outcome.delta, { A: 192000, B: -192000 });
  assert.equal(t.current().clock.result?.kind, "settled");
  assert.ok(!("replay" in t.current()));
});

test("T05 リーチ後の暗槓は手牌を問わず同じ手順で確定後にだけ全分解を裁定", async () => {
  for (const [first, second, valid] of [
    ["1113444566789", "2222333455566", true],
    ["1112223335556", "2344445666777", false],
  ] as const) {
    const t = table();
    await t.start(first, second, "981");
    await t.send("A", "reach");
    await t.send("B", "draw");
    await t.send("B", "discard");
    await t.send("A", "draw");
    assert.equal(t.view("A").decision?.phase, "discard");
    assert.equal(t.view("B").board.players.A.riichi, "double");
    await t.send("A", "closedKan", [1, 1, 1, 1]);
    const board = t.view("A").board;
    if (valid) {
      assert.equal(board.status, "ongoing");
      assert.equal(board.players.A.melds[0].kind, "closedKan");
      assert.equal(board.wallRemaining, 6);
    } else {
      assert.equal(board.status, "chombo");
      assert.equal(board.outcome.reason, "invalid_kan");
      assert.equal(board.deposits, 0);
      assert.equal(board.players.A.points, 52000);
    }
  }
});

test("T04 リーチ宣言牌への誤大明槓はリーチの聴牌判定より後、いずれも山を減らさない", async () => {
  for (const first of [A, B]) {
    const t = table();
    await t.start(first, C, "5");
    await t.send("A", "reach");
    await t.send("B", "openKan", [2, 3, 4]);
    const board = t.view("B").board;
    assert.equal(board.status, "chombo");
    assert.equal(board.outcome.reason, first === A ? "invalid_kan" : "noten_riichi");
    assert.equal(board.outcome.offender, first === A ? "B" : "A");
    assert.equal(board.wallRemaining, 9);
    assert.equal(board.deposits, 0);
  }
});

test("T05 大明槓の3枚指定は正誤とも受理し、誤槓では山を減らさない", async () => {
  for (const third of [5, 8]) {
    const t = table();
    await t.start(C, "1114555888999", "523");
    await t.send("A", "discard");
    await t.send("B", "openKan", [5, 5, third]);
    const board = t.view("A").board;
    if (third === 5) {
      assert.equal(board.status, "ongoing");
      assert.deepEqual(board.players.B.melds, [{ kind: "openKan", tiles: [5, 5, 5, 5] }]);
      assert.equal(board.wallRemaining, 8);
      assert.equal(t.view("B").decision?.phase, "discard");
    } else {
      assert.equal(board.status, "chombo");
      assert.equal(board.outcome.reason, "invalid_kan");
      assert.equal(board.wallRemaining, 9);
    }
  }
});

test("T05/T18 加槓の牌違いは即チョンボ、5の見送り後に別の待ち8でロンしてもフリテン", async () => {
  for (const rank of [5, 8]) {
    const t = table();
    await t.start("1122334466778", "1144555667889", "523");
    await t.send("A", "discard");
    await t.send("B", "pon", [5, 5]);
    await t.send("B", "discard", [9]);
    await t.send("A", "draw");
    await t.send("A", "discard");
    await t.send("B", "draw");
    await t.send("B", "addedKan", [rank]);
    if (rank === 5) {
      await t.send("A", "pass");
      await t.send("B", "discard", [8]);
      await t.send("A", "ron");
    }
    const board = t.view("B").board;
    assert.equal(board.status, "chombo");
    assert.equal(board.outcome.reason, rank === 5 ? "invalid_ron" : "invalid_kan");
    assert.equal(board.outcome.offender, rank === 5 ? "A" : "B");
    assert.equal(board.players.B.melds[0].kind, rank === 5 ? "addedKan" : "pon");
    assert.equal(board.wallRemaining, rank === 5 ? 6 : 7);
  }
});

test("T01/T05/T12/T19 加槓保留で再接続し、ロンは自河フリテン、見送り・時間切れでだけ嶺上を取得", async () => {
  for (const reply of ["ron", "pass", "timeout"] as const) {
    const t = table();
    await t.start(C, "1114555888999", "523");
    await t.send("A", "discard");
    await t.send("B", "pon", [5, 5]);
    await t.send("B", "discard", [9]);
    await t.send("A", "draw");
    await t.send("A", "discard");
    await t.send("B", "draw");
    const kan = t.input("B", "addedKan", [5]);
    await t.send("B", "addedKan", [5]);
    const pending = t.view("A");
    assert.equal(pending.board.status, "ongoing");
    assert.equal(pending.board.players.B.melds[0].kind, "pon");
    assert.equal(pending.board.wallRemaining, 7);
    assert.deepEqual(pending.board.phase, { kind: "robKan", declarer: "B", rank: 5, ponId: "0" });
    assert.ok(!JSON.stringify(pending).includes(kan.tileIds[0]));
    assert.equal(pending.decision?.phase, "robKan");
    assert.equal(await t.presence(200, "A", "reconnect"), "accepted");
    assert.deepEqual(t.view("A"), pending);
    if (reply === "timeout") {
      t.setTime(65100);
      assert.equal(await t.flow.alarm(t.current(), 65100), "timeout");
    } else {
      assert.equal(
        await t.flow.receive(t.current(), 200, { seat: "A", generation: 2 }, t.input("A", reply)),
        "accepted",
      );
    }
    const board = t.view("A").board;
    if (reply === "ron") {
      // 二人制なのでポンの元の5は必ず応答者の河にある。鳴かれた牌もフリテンに含む。
      assert.equal(board.status, "chombo");
      assert.equal(board.outcome.reason, "invalid_ron");
      assert.equal(board.outcome.offender, "A");
      assert.equal(board.players.B.melds[0].kind, "pon");
      assert.equal(board.wallRemaining, 7);
    } else {
      assert.equal(board.status, "ongoing");
      assert.equal(board.players.B.melds[0].kind, "addedKan");
      assert.equal(board.wallRemaining, 6);
      assert.equal(t.view("B").decision?.seat, "B");
      assert.equal(t.view("B").decision?.phase, "discard");
      assert.equal(t.view("B").decision?.openedAt, reply === "timeout" ? 65100 : 200);
    }
  }
});

test("T12/T17 別席、旧世代、偽の点数と他席の牌は裁定せず、同じ受付で本人が確定できる", async () => {
  const t = table();
  await t.start(A, C, "5");
  const before = t.current();
  const count = t.writes.length;
  const request = t.input("A", "discard");
  const other = t.view("B").board;
  assert.equal(other.status, "ongoing");
  for (const [seat, generation, data] of [
    ["B", 1, request],
    ["A", 0, t.input("A", "tsumo")],
    ["A", 1, { ...request, points: 200000 }],
    ["A", 1, { ...request, tileIds: [other.hand.concealed[0].id] }],
  ] as const)
    assert.equal(await t.flow.receive(before, 101, { seat, generation }, data), "rejected");
  assert.equal(t.writes.length, count);
  assert.deepEqual(t.current(), before);
  await t.send("A", "discard");
  assert.equal(t.view("B").lastOperationId, null);
});

test("T17 引き継ぎ後は旧端末の誤ロン・切断・自動復帰を無視し、新端末だけが元の受付で確定", async () => {
  const t = table();
  await t.start(C, B, "5");
  await t.send("A", "discard");
  const before = t.current();
  const request = t.input("B", "draw");
  assert.equal(await t.presence(200, "B", "reconnect"), "accepted");
  before.clock.connections.B.generation = 2;
  const count = t.writes.length;
  const old = { seat: "B", generation: 1 } as const;
  assert.equal(await t.flow.receive(t.current(), 201, old, t.input("B", "ron")), "rejected");
  assert.equal(await t.presence(202, "B", "disconnect"), "ignored");
  assert.equal(await t.presence(203, "B", "reconnect"), "ignored");
  assert.equal(t.writes.length, count);
  assert.deepEqual(t.current(), before);
  const mobile = { seat: "B", generation: 2 } as const;
  assert.equal(await t.flow.receive(t.current(), 204, mobile, request), "accepted");
  assert.equal(await t.flow.receive(t.current(), 205, mobile, request), "duplicate");
  assert.equal(t.view("B").board.players.B.handCount, 14);
  assert.equal(t.current().version, 2);
});

test("T12/T17/T20 手番外でも本人の現局面でのみ降参し、局中の供託と山を取り消す", async () => {
  const t = table();
  await t.start(A, C, "5");
  await t.send("A", "reach");
  await t.send("B", "draw");
  assert.equal(t.view("A").board.deposits, 1);
  const input = { type: "surrender", matchId: "match", handId: "hand", version: 2 };
  const seat = { seat: "A", generation: 1 } as const;
  const before = t.current();
  for (const change of [{ version: 1 }, { handId: "old" }, { matchId: "old" }, { loser: "B" }])
    assert.equal(await t.flow.receive(before, 150, seat, { ...input, ...change }), "rejected");
  assert.equal(await t.flow.receive(before, 150, { ...seat, generation: 0 }, input), "rejected");
  assert.deepEqual(t.current(), before);
  assert.equal(await t.flow.receive(before, 200, seat, input), "ended");
  const end = t.current();
  assert.equal(end.kind, "cancelled");
  assert.deepEqual(end.points, [100000, 100000]);
  assert.equal(end.deposits, 0);
  assert.equal("replay" in end, false);
  assert.deepEqual(end.clock.result, { kind: "surrender", loser: "A", at: 200 });
  const count = t.writes.length;
  await t.flow.receive(end, 300, { ...seat, seat: "B" }, input);
  await t.flow.alarm(end, 100000);
  assert.equal(t.writes.length, count);
});

test("T16/T20 期限に届いた降参を次の判断に持ち越さず、片側の満了と同時なら切断が先", async () => {
  for (const lost of [false, true]) {
    const t = table();
    await t.start(B, C, "5");
    if (lost) await t.presence(100, "B", "disconnect");
    t.setTime(60100);
    const input = { type: "surrender", matchId: "match", handId: "hand", version: 0 };
    const sender = { seat: "A", generation: 1 } as const;
    const result = await t.flow.receive(t.current(), 60100, sender, input);
    if (lost) {
      assert.equal(result, "ended");
      assert.deepEqual(t.flow.outcome(t.current()), {
        kind: "disconnect",
        loser: "B",
        at: 60100,
        durationMs: 60000,
        points: { A: 100000, B: 100000 },
        wins: { A: 0, B: 0 },
        chombos: { A: 0, B: 0 },
      });
    } else {
      assert.equal(result, "timeout");
      assert.equal(t.current().version, 1);
      assert.equal(await t.flow.receive(t.current(), 60101, sender, input), "rejected");
      assert.equal(t.current().clock.result, null);
    }
  }
});

test("T07/T20 チョンボ精算で0点なら続行、飛びなら後続の降参を適用しない", async () => {
  for (const points of [47000, 48000]) {
    const t = table();
    await t.flow.start(
      createClock("match", { A: 1, B: 1 }),
      { handId: "hand", dealer: "A", points: [points, 199000 - points], deposits: 1, honba: 2 },
      deal(B, C, "5"),
    );
    await t.send("A", "tsumo");
    assert.equal(t.view("A").board.players.A.points, points - 48000);
    assert.equal(t.current().clock.result?.kind, points === 47000 ? "settled" : undefined);
    const input = { type: "surrender", matchId: "match", handId: "hand", version: 1 };
    assert.equal(
      await t.flow.receive(t.current(), 101, { seat: "B", generation: 1 }, input),
      "ended",
    );
    const result = t.flow.outcome(t.current());
    assert.ok(result.kind !== "invalid");
    assert.equal(result.kind, points === 47000 ? "settled" : "surrender");
    assert.equal(result.loser, points === 47000 ? "A" : "B");
    assert.deepEqual(result.chombos, { A: 1, B: 0 });
    assert.deepEqual(result.points, { A: points - 48000, B: 248000 - points });
  }
});

test("T11 切断で山も受付も変えず、重複通知があっても60秒ちょうどから復帰より敗北を優先", async () => {
  for (const elapsed of [59000, 59999, 60000, 60001]) {
    const t = table();
    await t.start(A, C, "5");
    const before = t.current();
    assert.equal(await t.presence(100, "A", "disconnect"), "accepted");
    assert.equal(await t.presence(200, "A", "disconnect"), "ignored");
    before.clock.connections.A.disconnectedAt = 100;
    assert.deepEqual(t.current(), before);
    const result = await t.presence(100 + elapsed, "A", "reconnect");
    if (elapsed < 60000) {
      assert.equal(result, "accepted");
      before.clock.connections.A.generation = 2;
      before.clock.connections.A.disconnectedAt = null;
      assert.deepEqual(t.current(), before);
    } else {
      assert.equal(result, "ended");
      assert.equal(t.current().version, 0);
      assert.deepEqual(t.current().clock.result, { kind: "disconnect", loser: "A", at: 60100 });
    }
  }
});

test("T11/T16/T22 disconnect rollback preserves the original detection time", async () => {
  for (const pending of [false, true]) {
    const t = table();
    await t.start(A, C, "5");
    if (pending) {
      const hand = t.current();
      hand.clock.decision = null;
      t.writes.push(hand);
    }
    const before = t.current();
    const store = memoryStore(t.writes);
    const failure = new Error("first save failed");
    const attempts: Hand[] = [];
    const storage = {
      ...store,
      load: t.current,
      save: async (next: Hand) => {
        attempts.push(structuredClone(next));
        if (attempts.length === 1) throw failure;
        await store.save(next);
      },
    };
    const flow = createHandFlow(engine, storage, () => 100);
    const connection = { seat: "A", generation: 1 } as const;
    await assert.rejects(flow.presence(before, 100, connection, "disconnect"), (error) => {
      assert.equal(error, failure);
      return true;
    });
    assert.equal(t.current().clock.connections.A.disconnectedAt, 100);
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[1], attempts[0]);
    const expected = structuredClone(before);
    expected.clock.connections.A.disconnectedAt = 100;
    assert.deepEqual(t.current(), expected);

    const restored = createHandFlow(engine, store, () => 100);
    const count = t.writes.length;
    assert.equal(
      await restored.presence(t.current(), 101, connection, "disconnect"),
      pending ? "held" : "ignored",
    );
    assert.equal(t.writes.length, count);
    if (pending) {
      assert.equal(await restored.alarm(t.current(), 60100), "held");
      assert.equal(t.writes.length, count);
      assert.equal(await restored.resolveHeld(t.current(), 60100), "ended");
      assert.deepEqual(restored.outcome(t.current()), {
        kind: "invalid",
        reason: "serviceFailure",
        at: 60100,
      });
    } else {
      assert.equal(await restored.alarm(t.current(), 60099), "ignored");
      assert.equal(t.writes.length, count);
      const lateWrites = [t.current()];
      const late = createHandFlow(engine, memoryStore(lateWrites), () => 60101);
      assert.equal(await late.alarm(lateWrites.at(-1)!, 60101), "ended");
      assert.deepEqual(lateWrites.at(-1)!.clock.result, {
        kind: "disconnect",
        loser: "A",
        at: 60100,
      });
      assert.equal(await restored.alarm(t.current(), 60100), "ended");
      assert.deepEqual(t.current().clock.result, { kind: "disconnect", loser: "A", at: 60100 });
      assert.equal(await restored.alarm(t.current(), 60101), "ignored");
      assert.equal(t.writes.length, count + 1);
    }
  }
});

test("T11/T17/T22 disconnect rollback never overwrites uncertain or changed storage", async () => {
  for (const scenario of [
    "sync-loss",
    "changed-generation",
    "changed-hand",
    "missing",
    "load-error",
    "no-load",
    "persistent",
  ]) {
    const t = table();
    await t.start(A, C, "5");
    const before = t.current();
    const changed = structuredClone(before);
    if (scenario === "changed-generation") changed.clock.connections.A.generation++;
    else changed.startedAt++;
    const store = memoryStore(t.writes);
    const failure = new Error("first save failed");
    const attempts: Hand[] = [];
    const storage = {
      ...store,
      ...(scenario === "no-load"
        ? {}
        : {
            load: () => {
              if (scenario === "load-error") throw new Error("load failed");
              return scenario === "missing" ? null : t.current();
            },
          }),
      save: async (next: Hand) => {
        attempts.push(structuredClone(next));
        if (attempts.length === 1) {
          if (scenario === "sync-loss") await store.save(next);
          if (scenario === "changed-generation" || scenario === "changed-hand")
            await store.save(changed);
          throw failure;
        }
        throw new Error("second save failed");
      },
    };
    const flow = createHandFlow(engine, storage, () => 100);
    await assert.rejects(
      flow.presence(before, 100, { seat: "A", generation: 1 }, "disconnect"),
      (error) => {
        assert.equal(error, failure);
        return true;
      },
    );
    assert.equal(attempts.length, scenario === "persistent" ? 2 : 1, scenario);
    if (scenario === "sync-loss") {
      assert.deepEqual(t.current(), attempts[0]);
      const count = t.writes.length;
      assert.equal(await t.presence(101, "A", "disconnect"), "ignored");
      assert.equal(t.writes.length, count);
    } else if (scenario === "changed-generation" || scenario === "changed-hand")
      assert.deepEqual(t.current(), changed);
    else assert.deepEqual(t.current(), before);
  }
});

test("T11/T16/T22 deadline disconnect rollback retains the timeout and original clock", async () => {
  const t = table();
  await t.start(A, C, "5");
  const before = t.current();
  const store = memoryStore(t.writes);
  const failure = new Error("first save failed");
  const attempts: Hand[] = [];
  const runCounts: number[] = [];
  let runs = 0;
  let loads = 0;
  let prepared = 0;
  const flow = createHandFlow(
    {
      ...engine,
      run: (...args: Parameters<typeof engine.run>) => {
        runs++;
        return engine.run(...args);
      },
    },
    {
      ...store,
      load: () => {
        loads++;
        return t.current();
      },
      save: async (next) => {
        attempts.push(structuredClone(next));
        runCounts.push(runs);
        if (attempts.length === 1) throw failure;
        await store.save(next);
      },
      prepareOpen: async () => {
        prepared++;
        return store.prepareOpen();
      },
    },
    () => 60101,
  );
  const connection = { seat: "A", generation: 1 } as const;
  await assert.rejects(flow.presence(before, 60101, connection, "disconnect"), (error) => {
    assert.equal(error, failure);
    return true;
  });
  assert.equal(attempts.length, 2);
  assert.equal(loads, 1);
  assert.deepEqual(attempts[1], attempts[0]);
  assert.ok(runCounts[0] > 0);
  assert.equal(runCounts[1], runCounts[0]);
  assert.equal(runs, runCounts[0]);
  assert.equal(prepared, 0);
  const pending = t.current();
  assert.deepEqual(pending, attempts[0]);
  assert.equal(pending.version, before.version + 1);
  assert.equal(pending.clock.decision, null);
  assert.equal(pending.clock.connections.A.disconnectedAt, 60101);
  assert.throws(() => flow.view(pending, "A"), /Hand not available/);

  const count = t.writes.length;
  assert.equal(await flow.presence(pending, 65101, connection, "disconnect"), "held");
  assert.equal(t.writes.length, count);
  assert.equal(attempts.length, 2);
  const restored = createHandFlow(engine, store, () => 65101);
  assert.equal(await restored.recover(t.current()), "opened");
  assert.equal(t.current().clock.connections.A.disconnectedAt, 60101);
  assert.equal(await restored.presence(t.current(), 120102, connection, "reconnect"), "ended");
  assert.deepEqual(t.current().clock.result, { kind: "disconnect", loser: "A", at: 120101 });
});

test("T11/T16/T22 late recovery cannot restart the disconnect clock after rollback", async () => {
  const t = table();
  await t.start(A, C, "5");
  const store = memoryStore(t.writes);
  let fail = true;
  let time = 60101;
  const flow = createHandFlow(
    engine,
    {
      ...store,
      load: t.current,
      save: async (next) => {
        if (fail) {
          fail = false;
          throw new Error("first save failed");
        }
        await store.save(next);
      },
    },
    () => time,
  );
  const connection = { seat: "A", generation: 1 } as const;
  await assert.rejects(
    flow.presence(t.current(), time, connection, "disconnect"),
    /first save failed/,
  );
  time = 65101;
  await flow.presence(t.current(), time, connection, "disconnect");
  if (!t.current().clock.decision) await flow.recover(t.current());
  time = 120102;
  assert.equal(await flow.presence(t.current(), time, connection, "reconnect"), "ended");
  assert.deepEqual(t.current().clock.result, { kind: "disconnect", loser: "A", at: 120101 });
});

test("T11/T16/T22 deadline disconnect compensation does not overwrite uncertain storage", async () => {
  for (const scenario of [
    "sync-loss",
    "changed-generation",
    "changed-hand",
    "missing",
    "load-error",
    "no-load",
    "persistent",
  ]) {
    const t = table();
    await t.start(A, C, "5");
    const before = t.current();
    const changed = structuredClone(before);
    if (scenario === "changed-generation") changed.clock.connections.A.generation++;
    else changed.startedAt++;
    const store = memoryStore(t.writes);
    const failure = new Error("first save failed");
    const attempts: Hand[] = [];
    let loads = 0;
    let prepared = 0;
    const flow = createHandFlow(
      engine,
      {
        ...store,
        ...(scenario === "no-load"
          ? {}
          : {
              load: () => {
                loads++;
                if (scenario === "load-error") throw new Error("load failed");
                return scenario === "missing" ? null : t.current();
              },
            }),
        save: async (next) => {
          attempts.push(structuredClone(next));
          if (attempts.length === 1) {
            if (scenario === "sync-loss") await store.save(next);
            if (scenario === "changed-generation" || scenario === "changed-hand")
              await store.save(changed);
            throw failure;
          }
          throw new Error("second save failed");
        },
        prepareOpen: async () => {
          prepared++;
          return store.prepareOpen();
        },
      },
      () => 60101,
    );
    await assert.rejects(
      flow.presence(before, 60101, { seat: "A", generation: 1 }, "disconnect"),
      (error) => {
        assert.equal(error, failure);
        return true;
      },
    );
    assert.equal(attempts.length, scenario === "persistent" ? 2 : 1, scenario);
    assert.equal(loads, scenario === "no-load" ? 0 : 1, scenario);
    assert.equal(prepared, 0, scenario);
    if (scenario === "persistent") assert.deepEqual(attempts[1], attempts[0]);
    if (scenario === "sync-loss") assert.deepEqual(t.current(), attempts[0]);
    else if (scenario === "changed-generation" || scenario === "changed-hand")
      assert.deepEqual(t.current(), changed);
    else assert.deepEqual(t.current(), before);
  }
});

test("T16/T22 deadline disconnect reconciles only a failed initial save", async () => {
  for (const scenario of ["success", "prepare-failure", "open-failure"]) {
    const t = table();
    await t.start(A, C, "5");
    const store = memoryStore(t.writes);
    let attempts = 0;
    let loads = 0;
    let prepared = 0;
    let published = 0;
    const flow = createHandFlow(
      engine,
      {
        ...store,
        load: () => {
          loads++;
          return t.current();
        },
        save: async (next) => {
          attempts++;
          await store.save(next);
        },
        prepareOpen: async () => {
          prepared++;
          if (scenario === "prepare-failure") throw new Error("prepare failed");
          const publish = await store.prepareOpen();
          return (opened) => {
            if (scenario === "open-failure") throw new Error("open failed");
            published++;
            return publish(opened);
          };
        },
      },
      () => 60101,
    );
    const operation = flow.presence(t.current(), 60101, { seat: "A", generation: 1 }, "disconnect");
    if (scenario === "success") assert.equal(await operation, "accepted");
    else await assert.rejects(operation, /failed/);
    assert.equal(attempts, 1, scenario);
    assert.equal(loads, 0, scenario);
    assert.equal(prepared, 1, scenario);
    assert.equal(published, scenario === "success" ? 1 : 0, scenario);
    assert.equal(t.current().clock.connections.A.disconnectedAt, 60101);
    assert.equal(t.current().clock.decision === null, scenario !== "success", scenario);
  }
});

test("T16/T17/T22 deadline compensation excludes stale, duplicate and non-disconnect events", async () => {
  for (const scenario of ["old", "disconnected", "reconnect", "missingSocket", "alarm", "action"]) {
    const t = table();
    await t.start(A, C, "5");
    if (scenario === "disconnected") await t.presence(200, "A", "disconnect");
    const before = t.current();
    const failure = new Error("save failed");
    let attempts = 0;
    let loads = 0;
    let prepared = 0;
    const flow = createHandFlow(
      engine,
      memoryStore(t.writes, {
        load: () => {
          loads++;
          return t.current();
        },
        save: async () => {
          attempts++;
          throw failure;
        },
        prepareOpen: async () => {
          prepared++;
          throw new Error("unexpected open");
        },
      }),
      () => 60101,
    );
    const connection = { seat: "A", generation: scenario === "old" ? 0 : 1 } as const;
    const operation =
      scenario === "alarm"
        ? flow.alarm(before, 60101)
        : scenario === "action"
          ? flow.receive(before, 60101, connection, t.input("A", "discard"))
          : flow.presence(
              before,
              60101,
              connection,
              scenario === "reconnect" || scenario === "missingSocket" ? scenario : "disconnect",
            );
    await assert.rejects(operation, (error) => {
      assert.equal(error, failure);
      return true;
    });
    assert.equal(attempts, 1, scenario);
    assert.equal(loads, 0, scenario);
    assert.equal(prepared, 0, scenario);
    assert.deepEqual(t.current(), before);
  }
});

test("T16/T23 deadline disconnect compensation preserves the first end and both-missing clock", async () => {
  for (const terminal of [false, true]) {
    const t = table();
    await t.start(A, C, "5");
    await t.presence(terminal ? 101 : 60090, "B", "disconnect");
    const before = t.current();
    const store = memoryStore(t.writes);
    const attempts: Hand[] = [];
    let prepared = 0;
    const flow = createHandFlow(
      engine,
      {
        ...store,
        load: t.current,
        save: async (next) => {
          attempts.push(structuredClone(next));
          if (attempts.length === 1) throw new Error("first save failed");
          await store.save(next);
        },
        prepareOpen: async () => {
          prepared++;
          return store.prepareOpen();
        },
      },
      () => 60102,
    );
    await assert.rejects(
      flow.presence(before, 60102, { seat: "A", generation: 1 }, "disconnect"),
      /first save failed/,
    );
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[1], attempts[0]);
    assert.deepEqual(t.current(), attempts[0]);
    assert.equal(prepared, 0);
    if (terminal) {
      assert.equal(t.current().clock.connections.A.disconnectedAt, null);
      assert.deepEqual(t.current().clock.result, { kind: "disconnect", loser: "B", at: 60101 });
    } else {
      assert.equal(t.current().clock.connections.A.disconnectedAt, 60102);
      assert.equal(await flow.resolveHeld(t.current(), 70101), "held");
      assert.equal(await flow.resolveHeld(t.current(), 70102), "ended");
      assert.deepEqual(flow.outcome(t.current()), {
        kind: "invalid",
        reason: "bothMissing",
        at: 70102,
      });
    }
  }
});

test("T16/T22 deadline disconnect compensation does not redeal or reserve twice", async () => {
  const t = table();
  await t.start(B, C, "5");
  await t.send("A", "tsumo");
  const before = t.current();
  assert.equal(before.kind, "settled");
  const at = before.clock.decision!.deadline + 1;
  const store = memoryStore(t.writes);
  const attempts: Hand[] = [];
  const runCounts: number[] = [];
  let runs = 0;
  let prepared = 0;
  let reserves = 0;
  const flow = createHandFlow(
    {
      ...engine,
      run: (...args: Parameters<typeof engine.run>) => {
        runs++;
        return engine.run(...args);
      },
    },
    {
      ...store,
      load: t.current,
      save: async (next) => {
        attempts.push(structuredClone(next));
        runCounts.push(runs);
        if (attempts.length === 1) throw new Error("first save failed");
        await store.save(next);
      },
      prepareOpen: async () => {
        prepared++;
        return store.prepareOpen();
      },
    },
    () => at,
    () => reserves++,
  );
  await assert.rejects(
    flow.presence(before, at, { seat: "A", generation: 1 }, "disconnect"),
    /first save failed/,
  );
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1], attempts[0]);
  assert.deepEqual(t.current(), attempts[0]);
  assert.notEqual(t.current().handId, before.handId);
  assert.equal(t.current().clock.decision, null);
  assert.equal(t.current().clock.connections.A.disconnectedAt, at);
  assert.equal(reserves, 1);
  assert.deepEqual(runCounts, [1, 1]);
  assert.equal(prepared, 0);
});

test("T16/T17/T22 rollback compensation excludes other presence and deadline paths", async () => {
  for (const scenario of [
    "before-deadline",
    "deadline",
    "after-deadline",
    "old",
    "reconnect",
    "missingSocket",
  ]) {
    const t = table();
    await t.start(A, C, "5");
    const before = t.current();
    const store = memoryStore(t.writes);
    const failure = new Error("save failed");
    const attempts: Hand[] = [];
    const storage = {
      ...store,
      load: t.current,
      save: async (next: Hand) => {
        attempts.push(structuredClone(next));
        if (attempts.length === 1) throw failure;
        await store.save(next);
      },
    };
    const flow = createHandFlow(engine, storage, () => 60101);
    const at =
      scenario === "before-deadline"
        ? 60099
        : scenario === "deadline"
          ? 60100
          : scenario === "after-deadline"
            ? 60101
            : 100;
    const generation = scenario === "old" ? 0 : 1;
    const type = scenario === "reconnect" || scenario === "missingSocket" ? scenario : "disconnect";
    const result = flow.presence(before, at, { seat: "A", generation }, type);
    if (scenario === "old") assert.equal(await result, "ignored");
    else
      await assert.rejects(result, (error) => {
        assert.equal(error, failure);
        return true;
      });
    assert.equal(
      attempts.length,
      scenario === "old"
        ? 0
        : scenario === "before-deadline" || scenario === "deadline" || scenario === "after-deadline"
          ? 2
          : 1,
      scenario,
    );
    if (scenario === "before-deadline") {
      const expected = structuredClone(before);
      expected.clock.connections.A.disconnectedAt = at;
      assert.deepEqual(t.current(), expected);
    } else if (scenario === "deadline" || scenario === "after-deadline") {
      assert.deepEqual(attempts[1], attempts[0]);
      assert.deepEqual(t.current(), attempts[0]);
      assert.equal(t.current().version, before.version + 1);
      assert.equal(t.current().clock.decision, null);
      assert.equal(t.current().clock.connections.A.disconnectedAt, at);
    } else assert.deepEqual(t.current(), before);
  }
});

test("T11/T22 disconnect reconciliation does no normal reads and handles a lost retry response", async () => {
  for (const interrupted of [false, true]) {
    const t = table();
    await t.start(A, C, "5");
    const before = t.current();
    const store = memoryStore(t.writes);
    const failure = new Error("first save failed");
    let loads = 0;
    let attempts = 0;
    const storage = {
      ...store,
      load: () => {
        loads++;
        return t.current();
      },
      save: async (next: Hand) => {
        attempts++;
        if (interrupted && attempts === 1) throw failure;
        await store.save(next);
        if (interrupted) throw new Error("retry sync response lost");
      },
    };
    const flow = createHandFlow(engine, storage, () => 100);
    const result = flow.presence(before, 100, { seat: "A", generation: 1 }, "disconnect");
    if (interrupted)
      await assert.rejects(result, (error) => {
        assert.equal(error, failure);
        return true;
      });
    else assert.equal(await result, "accepted");
    assert.equal(attempts, interrupted ? 2 : 1);
    assert.equal(loads, interrupted ? 1 : 0);
    const expected = structuredClone(before);
    expected.clock.connections.A.disconnectedAt = 100;
    assert.deepEqual(t.current(), expected);
    const count = t.writes.length;
    assert.equal(await t.presence(101, "A", "disconnect"), "ignored");
    assert.equal(t.writes.length, count);
  }
});

test("T23 disconnect rollback preserves both-missing deadline after restart", async () => {
  const t = table();
  await t.start(A, C, "5");
  await t.presence(100, "B", "disconnect");
  const before = t.current();
  const store = memoryStore(t.writes);
  const failure = new Error("first save failed");
  let attempts = 0;
  const storage = {
    ...store,
    load: t.current,
    save: async (next: Hand) => {
      attempts++;
      if (attempts === 1) throw failure;
      await store.save(next);
    },
  };
  const flow = createHandFlow(engine, storage, () => 200);
  await assert.rejects(
    flow.presence(before, 200, { seat: "A", generation: 1 }, "disconnect"),
    (error) => {
      assert.equal(error, failure);
      return true;
    },
  );
  assert.equal(attempts, 2);
  const expected = structuredClone(before);
  expected.clock.connections.A.disconnectedAt = 200;
  assert.deepEqual(t.current(), expected);
  const restored = createHandFlow(engine, store, () => 10200);
  const count = t.writes.length;
  assert.equal(
    await restored.presence(t.current(), 201, { seat: "A", generation: 1 }, "disconnect"),
    "ignored",
  );
  assert.equal(await restored.alarm(t.current(), 10199), "ignored");
  assert.equal(t.writes.length, count);
  const lateWrites = [t.current()];
  const late = createHandFlow(engine, memoryStore(lateWrites), () => 10201);
  assert.equal(await late.alarm(lateWrites.at(-1)!, 10201), "ended");
  assert.deepEqual(late.outcome(lateWrites.at(-1)!), {
    kind: "invalid",
    reason: "bothMissing",
    at: 10200,
  });
  assert.equal(await restored.alarm(t.current(), 10200), "ended");
  assert.deepEqual(restored.outcome(t.current()), {
    kind: "invalid",
    reason: "bothMissing",
    at: 10200,
  });
  assert.equal(await restored.alarm(t.current(), 10201), "ignored");
  assert.equal(t.writes.length, count + 1);
});

for (const scenario of [
  "disconnect",
  "reconnect",
  "directReconnect",
  "missingSocket",
  "bothMissing",
  "alarm",
  "action",
  "held",
  "delayedOpen",
  "recoverOpen",
  "ordinary",
  "surrender",
  "sync-loss",
  "changed",
  "persistent",
] as const) {
  test(`T23 rollback preserves clock end: ${scenario}`, async () => {
    const t = table();
    await t.start(A, C, "5");
    if (scenario === "delayedOpen" || scenario === "ordinary") await t.send("A", "discard");
    await t.presence(
      scenario === "delayedOpen" || scenario === "ordinary" ? 101 : 100,
      "A",
      "disconnect",
    );
    if (scenario === "reconnect" || scenario === "bothMissing" || scenario === "recoverOpen")
      await t.presence(55100, "B", "disconnect");
    const store = memoryStore(t.writes);
    const before = t.current();
    if (scenario === "held" || scenario === "recoverOpen") {
      before.clock.decision = null;
      await store.save(before);
    }
    const changed = structuredClone(before);
    changed.clock.connections.B.generation++;
    const failure = new Error("first save failed");
    const attempts: Hand[] = [];
    const runCounts: number[] = [];
    let runs = 0;
    let prepared = 0;
    let published = 0;
    const times: Record<string, number> = {
      reconnect: 62100,
      bothMissing: 65100,
      recoverOpen: 59000,
      delayedOpen: 102,
      ordinary: 102,
      surrender: 102,
    };
    const at = times[scenario] ?? 60100;
    let time = at;
    const flow = createHandFlow(
      {
        ...engine,
        run: (...args: Parameters<typeof engine.run>) => {
          runs++;
          return engine.run(...args);
        },
      },
      {
        ...store,
        load: t.current,
        save: async (next) => {
          attempts.push(structuredClone(next));
          runCounts.push(runs);
          if (attempts.length === (scenario === "delayedOpen" ? 2 : 1)) {
            if (scenario === "sync-loss") await store.save(next);
            if (scenario === "changed") await store.save(changed);
            throw failure;
          }
          if (scenario === "persistent") throw new Error("second save failed");
          await store.save(next);
        },
        prepareOpen: async () => {
          prepared++;
          time = scenario === "delayedOpen" ? 60101 : scenario === "recoverOpen" ? 60100 : time;
          const publish = await store.prepareOpen();
          return (opened) => {
            published++;
            return publish(opened);
          };
        },
      },
      () => time,
    );
    const connection = { seat: "B", generation: 1 } as const;
    let operation: Promise<unknown>;
    if (scenario === "held") operation = flow.resolveHeld(before, at);
    else if (scenario === "alarm") operation = flow.alarm(before, at);
    else if (["action", "delayedOpen", "ordinary"].includes(scenario))
      operation = flow.receive(before, at, connection, t.input("B", "draw"));
    else if (scenario === "surrender")
      operation = flow.receive(before, at, connection, {
        type: "surrender",
        matchId: before.clock.matchId,
        handId: before.handId,
        version: before.version,
      });
    else {
      const type = ["reconnect", "directReconnect", "bothMissing", "recoverOpen"].includes(scenario)
        ? "reconnect"
        : scenario === "missingSocket"
          ? "missingSocket"
          : "disconnect";
      operation = flow.presence(before, at, connection, type);
    }
    await assert.rejects(operation, (error) => {
      assert.equal(error, failure);
      return true;
    });
    if (scenario === "disconnect")
      await t.flow.presence(t.current(), 60101, connection, "missingSocket");
    if (scenario === "reconnect") {
      const later = [
        await t.presence(63100, "A", "reconnect"),
        await t.presence(64100, "B", "reconnect"),
      ];
      assert.deepEqual(later, ["ended", "ended"]);
    }
    if (scenario === "changed") assert.deepEqual(t.current(), changed);
    else if (["persistent", "ordinary", "surrender"].includes(scenario))
      assert.deepEqual(t.current(), before);
    else {
      const endAt = scenario === "delayedOpen" ? 60101 : scenario === "recoverOpen" ? 60100 : at;
      assert.deepEqual(
        t.current().clock.result,
        scenario === "missingSocket" || scenario === "held" || scenario === "recoverOpen"
          ? { kind: "invalid", reason: "serviceFailure", at: endAt }
          : scenario === "bothMissing"
            ? { kind: "invalid", reason: "bothMissing", at: endAt }
            : { kind: "disconnect", loser: "A", at: endAt },
      );
      assert.deepEqual(t.current(), attempts[scenario === "delayedOpen" ? 1 : 0]);
      if (scenario === "reconnect" || scenario === "recoverOpen")
        assert.deepEqual(t.current().clock.connections.B, { generation: 2, disconnectedAt: null });
    }
    const once = ["sync-loss", "changed", "ordinary", "surrender"].includes(scenario);
    assert.equal(attempts.length, once ? 1 : scenario === "delayedOpen" ? 3 : 2);
    if (!once) {
      assert.deepEqual(attempts.at(-1), attempts.at(-2));
      assert.equal(runCounts.at(-1), runCounts.at(-2));
    }
    assert.equal(prepared, scenario === "delayedOpen" || scenario === "recoverOpen" ? 1 : 0);
    assert.equal(published, 0);
  });
}

test("T16 保存後だけ次の判断を開き、遅延した時間切れは次の打牌まで進めない", async () => {
  const t = table();
  await t.start(A, C, "5");
  await t.send("A", "discard");
  const before = t.current();
  before.clock.reserveMs = { A: 40000, B: 0 };
  assert.ok(before.clock.decision);
  before.clock.decision.deadline = 20100;
  t.setTime(50100);
  assert.equal(
    await t.flow.receive(before, 50100, { seat: "B", generation: 1 }, t.input("B", "ron")),
    "timeout",
  );
  const pending = t.writes.at(-2)!;
  assert.equal(pending.clock.decision, null);
  assert.throws(() => t.flow.view(pending, "A"));
  const view = t.view("B");
  assert.equal(view.decision?.deadline, 70100);
  assert.equal(view.decision?.phase, "discard");
  assert.equal(view.board.players.B.handCount, 14);
  assert.equal(view.board.players.B.river.length, 0);
});

test("T16 判断期限以降の切断は自動打牌と同時に保存し、次の提示が遅れても入口から60秒", async () => {
  for (const delay of [0, 1, 30000]) {
    const t = table();
    await t.start(A, C, "5");
    const hand = t.current();
    const at = hand.clock.decision!.deadline + delay;
    t.setTime(at + 5000);
    const connection = { seat: "A", generation: 1 } as const;
    assert.equal(await t.flow.presence(hand, at, connection, "disconnect"), "accepted");
    const pending = t.writes.at(-2)!;
    assert.equal(pending.version, 1);
    assert.equal(pending.clock.decision, null);
    assert.equal(pending.clock.connections.A.disconnectedAt, at);
    assert.equal(t.view("B").board.players.A.river.length, 1);
    assert.equal(t.view("B").decision?.openedAt, at + 5000);
    assert.equal(await t.flow.alarm(t.current(), at + 60000), "ended");
    assert.deepEqual(t.current().clock.result, { kind: "disconnect", loser: "A", at: at + 60000 });
  }
});

test("T17/T22 権限の再照合で保留中に期限を失った場合は敗北を付けず、確定済み結果を覆さない", async () => {
  for (const missing of [false, true]) {
    const t = table();
    await t.start(A, C, "5");
    if (missing) await t.presence(100, "A", "disconnect");
    const { decision } = t.current().clock;
    assert.equal(await t.flow.resolveLoginHold(t.current(), 60099), false);
    assert.deepEqual(t.current().clock.decision, decision);
    assert.equal(await t.flow.resolveLoginHold(t.current(), 60100), true);
    assert.deepEqual(t.flow.outcome(t.current()), {
      kind: "invalid",
      reason: "serviceFailure",
      at: 60100,
    });
  }
  const t = table();
  await t.start(A, C, "5");
  await t.presence(100, "A", "disconnect");
  await t.presence(200, "B", "disconnect");
  assert.equal(await t.flow.resolveLoginHold(t.current(), 10200), true);
  assert.deepEqual(t.flow.outcome(t.current()), {
    kind: "invalid",
    reason: "bothMissing",
    at: 10200,
  });
  assert.equal(await t.flow.resolveLoginHold(t.current(), 60100), false);
  assert.equal(t.flow.outcome(t.current()).at, 10200);
});

test("T16/T17 旧世代の切断でも到来済みの判断だけを進め、現世代の切断時計は始めない", async () => {
  const t = table();
  await t.start(A, C, "5");
  await t.presence(200, "A", "reconnect");
  assert.equal(await t.presence(60100, "A", "disconnect"), "ignored");
  assert.equal(t.current().version, 1);
  assert.deepEqual(t.current().clock.connections.A, { generation: 2, disconnectedAt: null });
  assert.equal(t.view("B").decision?.phase, "response");
});

test("T16 操作の到着から保存完了までに期限を過ぎても受理し、保存前の時刻を次の時計に使わない", async () => {
  const t = table();
  await t.start(A, C, "5");
  const hand = t.current();
  const deadline = hand.clock.decision!.deadline;
  let time = deadline - 1;
  const writes: Hand[] = [];
  const delayed = createHandFlow(
    engine,
    memoryStore(writes, {
      save: async (next) => {
        writes.push(structuredClone(next));
        await Promise.resolve();
        time = deadline + 1000;
      },
    }),
    () => time,
  );
  assert.equal(
    await delayed.receive(hand, time, { seat: "A", generation: 1 }, t.input("A", "discard")),
    "accepted",
  );
  assert.equal(writes.length, 2);
  assert.equal(writes[0].clock.decision, null);
  assert.equal(writes[1].clock.decision?.openedAt, deadline + 1000);
  assert.equal(writes[1].clock.decision?.deadline, deadline + 61000);
  assert.equal(writes[1].clock.reserveMs.A, 1);
});

test("T04/T16 受付開始の保存が60秒以上遅れても宣言牌にロンできる", async () => {
  const t = table();
  await t.start(B, C, "5");
  let time = 100;
  const store = memoryStore(t.writes);
  const flow = createHandFlow(
    engine,
    {
      ...store,
      prepareOpen: async () => {
        await Promise.resolve();
        time += 60001;
        return store.prepareOpen();
      },
    },
    () => time,
  );
  await flow.receive(t.current(), time, { seat: "A", generation: 1 }, t.input("A", "reach"));
  const at = time;
  const offered = t.view("B").decision!;
  assert.equal(
    await flow.receive(t.current(), at, { seat: "B", generation: 1 }, t.input("B", "ron")),
    "accepted",
  );
  assert.equal(t.view("B").board.players.B.points, 112000);
  assert.equal(offered.openedAt, at);
  assert.equal(offered.deadline, at + 60000);
});

test("T11/T22 受付開始の保存に失敗したまま切断期限を迎えても敗北を付けない", async () => {
  const t = table();
  await t.start(B, C, "5");
  const before = t.current();
  before.clock.connections.B.disconnectedAt = 100;
  const flow = createHandFlow(
    engine,
    memoryStore(t.writes, {
      prepareOpen: async () => () => {
        throw new Error("open failed");
      },
    }),
    () => 101,
  );
  await assert.rejects(
    flow.receive(before, 101, { seat: "A", generation: 1 }, t.input("A", "reach")),
    /open failed/,
  );
  const pending = t.current();
  assert.equal(pending.clock.decision, null);
  t.setTime(60100);
  assert.equal(await t.flow.recover(pending), "held");
  assert.equal(await t.flow.alarm(pending, 60100), "held");
  assert.equal(t.current().clock.result, null);
  assert.equal(await t.flow.receive(pending, 60100, { seat: "A", generation: 1 }, {}), "held");
  assert.equal(await t.presence(60100, "B", "reconnect"), "held");
  assert.equal(await t.presence(60100, "A", "disconnect"), "held");
  assert.deepEqual(t.current(), pending);
  assert.equal(await t.flow.resolveHeld(t.current(), 60100), "ended");
  const ended = t.current();
  assert.deepEqual(t.flow.outcome(ended), { kind: "invalid", reason: "serviceFailure", at: 60100 });
  assert.ok(!("replay" in ended));
  assert.equal(await t.flow.resolveHeld(ended, 60200), "ignored");
  assert.deepEqual(t.current(), ended);
});

test("T20/T22 局間の未提示で続行不能でも精算を維持し、確定済みの飛びは無効にしない", async () => {
  for (const points of [100000, 47000]) {
    const t = table();
    await t.start(B, C, "5", { points: [points, 200000 - points] });
    const before = t.current();
    before.clock.connections.B.disconnectedAt = 100;
    const interrupted = createHandFlow(
      engine,
      memoryStore(t.writes, {
        prepareOpen: async () => {
          throw Error("prepare failed");
        },
      }),
      () => 101,
    );
    const received = interrupted.receive(
      before,
      101,
      { seat: "A", generation: 1 },
      t.input("A", "tsumo"),
    );
    if (points === 47000) await received;
    else await assert.rejects(received, /prepare failed/);
    const saved = t.current();
    assert.equal(saved.kind, "settled");
    assert.equal(saved.clock.decision, null);
    const flow = createHandFlow(engine, memoryStore(t.writes), () => 60101);
    assert.equal(await flow.recover(saved), points === 47000 ? "ignored" : "held");
    const result = await flow.resolveHeld(saved, 60101);
    const after = t.current();
    assert.equal(after.kind, "settled");
    assert.deepEqual(after.result, saved.result);
    if (points === 47000) {
      assert.equal(result, "ignored");
      assert.equal(flow.outcome(after).kind, "settled");
    } else {
      assert.equal(result, "ended");
      assert.deepEqual(flow.outcome(after), {
        kind: "invalid",
        reason: "serviceFailure",
        at: 60100,
      });
    }
  }
});

test("T11/T22 復帰保存の失敗は呼び出し元に伝え、保存前後どちらの停止でも再読込から一度だけ交代", async () => {
  const t = table();
  await t.start(A, C, "5");
  await t.presence(100, "A", "disconnect");
  const before = t.current();
  const store = memoryStore(t.writes);
  for (const saved of [false, true]) {
    const flow = createHandFlow(
      engine,
      {
        ...store,
        save: async (next) => {
          if (saved) await store.save(next);
          throw new Error("save failed");
        },
      },
      () => 60101,
    );
    await assert.rejects(
      flow.presence(t.current(), 60099, { seat: "A", generation: 1 }, "reconnect"),
      /save failed/,
    );
    if (!saved) assert.deepEqual(t.current(), before);
  }
  assert.equal(await t.presence(60099, "A", "reconnect"), "ignored");
  assert.deepEqual(t.current().clock.connections.A, { generation: 2, disconnectedAt: null });
  assert.deepEqual(t.current().clock.decision, before.clock.decision);
  assert.equal(t.current().clock.result, null);
});

test("T11/T16 受付開始前の停止から未提示の判断だけを復元し、受付IDと元の切断時計を維持", async () => {
  const t = table();
  await t.start(B, C, "5");
  const before = t.current();
  before.clock.connections.B.disconnectedAt = 100;
  const broken = createHandFlow(
    engine,
    memoryStore(t.writes, {
      prepareOpen: async () => {
        throw new Error("storage unavailable");
      },
    }),
    () => 101,
  );
  await assert.rejects(
    broken.receive(before, 101, { seat: "A", generation: 1 }, t.input("A", "reach")),
    /storage unavailable/,
  );
  const pending = t.current();
  assert.equal(pending.version, 1);
  assert.equal(pending.accepted.length, 1);
  assert.throws(() => t.flow.view(pending, "B"));
  t.setTime(50000);
  assert.equal(await t.flow.recover(pending), "opened");
  const restored = t.current();
  assert.equal(restored.clock.connections.B.disconnectedAt, 100);
  assert.equal(restored.clock.decision?.receiptId, 2);
  assert.equal(restored.clock.decision?.openedAt, 50000);
  assert.equal(restored.clock.decision?.deadline, 110000);
  t.setTime(52000);
  assert.equal(await t.flow.recover(restored), "ignored");
  assert.deepEqual(t.current(), restored);
  assert.equal(await t.flow.alarm(restored, 60100), "ended");
  assert.equal(t.current().clock.result?.kind, "disconnect");
});

test("T11/T12 誤宣言の精算保存が失敗しても旧局面を変更せず、復元から一度だけ精算", async () => {
  const t = table();
  await t.start(B, C, "5");
  const before = t.current();
  const fail = createHandFlow(
    engine,
    memoryStore(t.writes, {
      save: async () => {
        throw new Error("save failed");
      },
    }),
    () => 101,
  );
  await assert.rejects(
    fail.receive(before, 100, { seat: "A", generation: 1 }, t.input("A", "tsumo")),
    /save failed/,
  );
  assert.deepEqual(before, t.current());
  assert.equal(t.view("B").board.status, "ongoing");
  await t.send("A", "tsumo");
  assert.equal(t.view("B").board.players.A.points, 52000);
});

test("T12 保存した終局に余分な属性があっても復帰表示に混入させない", async () => {
  const t = table();
  await t.start(A, C, "5");
  await t.send("A", "tsumo");
  const stored = t.current();
  assert.equal(stored.kind, "settled");
  Object.assign(stored.result, { wall: "hidden" });
  assert.equal("wall" in t.flow.view(stored, "B").board, false);
});

test("T12 保存時の局面版や進行状態と再生結果が違えば復帰表示を止める", async () => {
  const t = table();
  await t.start(A, C, "5");
  const stored = t.current();
  assert.equal(stored.kind, "playing");
  stored.replay.actions = [{ seat: 0, kind: "tsumo" }];
  assert.throws(() => t.flow.view(stored, "B"));
  stored.version = 1;
  assert.throws(() => t.flow.view(stored, "B"));
});

test("T18 3副露後に残る2345から5をチーし、2と5の両方が禁止なら即チョンボ", async () => {
  const t = table();
  await t.start("1222333444556", "1123456677889", "1675788999");
  for (const [pon, discard] of [
    [1, 8],
    [6, 8],
    [7, 9],
  ]) {
    await t.send("A", "discard");
    await t.send("B", "pon", [pon, pon]);
    await t.send("B", "discard", [discard]);
    await t.send("A", "draw");
  }
  await t.send("A", "discard");
  const before = t.view("B").board;
  assert.equal(before.status, "ongoing");
  assert.equal(before.players.B.melds.length, 3);
  assert.deepEqual(
    before.hand.concealed.map((tile) => tile.rank),
    [2, 3, 4, 5],
  );
  await t.send("B", "chi", [3, 4]);
  const after = t.view("A").board;
  assert.equal(after.status, "chombo");
  assert.equal(after.outcome.reason, "invalid_call");
  assert.equal(after.outcome.offender, "B");
  assert.equal(after.players.B.points, 68000);
});

test("T18 禁止打牌は無罰で時計を維持し、選び直した打牌で同巡内フリテンを解消", async () => {
  const t = table();
  await t.start("1122233445556", "1123446677889", "5367788999");
  await t.send("A", "discard");
  await t.send("B", "chi", [3, 4]);
  const state = t.current();
  const invalid = t.input("B", "discard", [2]);
  assert.equal(await t.flow.receive(state, 250, { seat: "B", generation: 1 }, invalid), "rejected");
  assert.deepEqual(t.current(), state);
  t.setTime(300);
  await t.send("B", "discard", [9]);
  await t.send("A", "draw");
  await t.send("A", "discard");
  await t.send("B", "ron");
  const result = t.view("B").board;
  assert.equal(result.status, "win_settled");
  assert.equal(result.outcome.rank, 3);
  assert.equal(result.outcome.delta.B, 8000);
});

test("T18 鳴き後の時間切れは食い替えを避け、保存後の復元と遅延アラームでは再抽選しない", async () => {
  const t = table();
  await t.start(A, C, "5");
  await t.send("A", "discard");
  await t.send("B", "chi", [3, 4]);
  const expires = t.view("B").decision!.deadline;
  t.setTime(expires);
  assert.equal(await t.flow.alarm(t.current(), expires), "timeout");
  const after = t.view("A");
  const discard = after.board.players.B.river[0];
  assert.ok(discard && ![2, 5].includes(discard.rank));
  const count = t.writes.length;
  assert.equal(await t.flow.alarm(t.current(), expires), "ignored");
  assert.equal(t.writes.length, count);
  assert.deepEqual(t.view("A"), after);
});

test("T23 双方不在の期限は手番より先に処理し、未精算の山と操作を残さない", async () => {
  const t = table();
  await t.start(A, C, "5");
  assert.equal(await t.presence(100, "A", "disconnect"), "accepted");
  assert.equal(await t.presence(100, "B", "disconnect"), "accepted");
  assert.equal(await t.flow.alarm(t.current(), 62000), "ended");
  const ended = t.current();
  assert.deepEqual(ended.clock.result, { kind: "invalid", reason: "bothMissing", at: 10100 });
  assert.equal("replay" in ended, false);
  assert.throws(() => t.flow.view(ended, "A"));
  const count = t.writes.length;
  assert.equal(await t.presence(62001, "B", "reconnect"), "ended");
  assert.equal(await t.presence(62002, "A", "disconnect"), "ended");
  assert.equal(t.writes.length, count);
});

test("T23 後の切断から連続10秒で無効。復帰と再切断では古い双方不在の予約を破棄", async () => {
  for (const at of [30099, 30100, 30101]) {
    const t = table();
    await t.start(A, C, "5");
    await t.presence(100, "A", "disconnect");
    await t.presence(20100, "B", "disconnect");
    const result = await t.presence(at, "B", "reconnect");
    if (at < 30100) {
      assert.equal(result, "accepted");
      assert.equal(await t.presence(30100, "B", "disconnect", 2), "accepted");
      assert.equal(await t.flow.alarm(t.current(), 30100), "ignored");
      assert.equal(await t.flow.alarm(t.current(), 40100), "ended");
    } else assert.equal(result, "ended");
    assert.deepEqual(t.current().clock.result, {
      kind: "invalid",
      reason: "bothMissing",
      at: at < 30100 ? 40100 : 30100,
    });
  }
});

test("T11/T23 片側満了と同時の相手の切断は双方不在に移らず、先に切れた席が敗北", async () => {
  const t = table();
  await t.start(A, C, "5");
  await t.presence(100, "A", "disconnect");
  assert.equal(await t.presence(60100, "B", "disconnect"), "ended");
  assert.deepEqual(t.current().clock.result, { kind: "disconnect", loser: "A", at: 60100 });
  assert.equal(t.current().clock.connections.B.disconnectedAt, null);
});

test("T16/T23 双方不在のまま判断期限を過ぎたら自動打牌し、元の受付時刻と復帰席で裁定", async () => {
  for (const seat of ["A", "B"] as const) {
    const t = table();
    await t.start(A, C, "5");
    await t.presence(100, "A", "disconnect");
    await t.presence(55100, "B", "disconnect");
    t.setTime(66100);
    const result = await t.flow.presence(t.current(), 62100, { seat, generation: 1 }, "reconnect");
    assert.equal(t.current().version, 1);
    if (seat === "B") {
      assert.equal(result, "ended");
      assert.deepEqual(t.current().clock.result, { kind: "disconnect", loser: "A", at: 62100 });
    } else {
      assert.equal(result, "accepted");
      assert.equal(t.view("B").decision?.openedAt, 66100);
      assert.equal(t.current().clock.connections.B.disconnectedAt, 55100);
      assert.equal(await t.flow.alarm(t.current(), 115100), "ended");
      assert.deepEqual(t.current().clock.result, { kind: "disconnect", loser: "B", at: 115100 });
    }
  }
});

test("T16/T23 判断期限と双方不在期限を過ぎた入力は自動打牌の後に無効を確定し、次の受付を開かない", async () => {
  for (const event of ["alarm", "receive", "reconnect"]) {
    const t = table();
    await t.start(A, C, "5");
    await t.presence(100, "A", "disconnect");
    await t.presence(55100, "B", "disconnect");
    t.setTime(66100);
    const count = t.writes.length;
    const hand = t.current();
    if (event === "alarm") assert.equal(await t.flow.alarm(hand, 66100), "ended");
    else if (event === "receive") {
      const connection = { seat: "A", generation: 1 } as const;
      assert.equal(await t.flow.receive(hand, 66100, connection, t.input("A", "tsumo")), "ended");
    } else assert.equal(await t.presence(66100, "B", "reconnect"), "ended");
    assert.equal(t.writes.length, count + 1);
    assert.equal(t.current().version, 1);
    assert.deepEqual(t.current().clock.result, {
      kind: "invalid",
      reason: "bothMissing",
      at: 65100,
    });
  }
});
