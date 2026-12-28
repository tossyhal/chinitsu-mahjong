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
  const flow = createHandFlow(engine, memoryStore(writes), () => time);
  function current() {
    return structuredClone(writes.at(-1)!);
  }
  async function start(first: string, second: string, wall: string) {
    await flow.start(
      createClock("match", { A: 1, B: 1 }),
      { handId: "hand", dealer: "A", points: [100000, 100000], deposits: 0, honba: 0 },
      deal(first, second, wall),
    );
  }
  function view(seat: Seat) {
    return flow.view(current(), seat);
  }
  function input(seat: Seat, type: Action["type"], ranks: number[] = []) {
    const { matchId, handId, version, decision, board } = view(seat);
    assert.equal(board.status, "ongoing");
    assert.ok(decision);
    const tileIds =
      type === "discard" || type === "reach"
        ? [board.hand.drawn!.id]
        : ranks.map((rank) => board.hand.concealed.find((t) => t.rank === rank)!.id);
    return {
      matchId,
      handId,
      version,
      receiptId: decision.receiptId,
      operationId: `op${version}`,
      action: { type },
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
    start,
    view,
    input,
    send,
    setTime: (now: number) => {
      time = now;
    },
  };
}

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
      const { board, decision } = t.view(seat);
      assert.equal(decision, null);
      assert.ok(board.status === "win_settled" || board.status === "chombo");
      assert.equal(board.outcome.delta.A, first === A ? 96000 : -48000);
      assert.equal(board.hands.A.length, 14);
    }
    assert(!JSON.stringify(t.current()).includes('"order"'));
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
  const disconnected = t.current();
  disconnected.clock.connections = {
    A: { generation: 1, disconnectedAt: 100 },
    B: { generation: 1, disconnectedAt: 100 },
  };
  assert.equal(await t.flow.alarm(disconnected, 62000), "ended");
  const ended = t.current();
  assert.deepEqual(ended.clock.result, { kind: "invalid", reason: "bothMissing", at: 10100 });
  assert.equal("replay" in ended, false);
  assert.throws(() => t.flow.view(ended, "A"));
});
