import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createRoundEngine, encodeRequest } from "../src/bridge.ts";

const root = new URL("../", import.meta.url);
const wasm = readFileSync(
  new URL("target/wasm32-unknown-unknown/release/chinitsu_engine_wasm.wasm", root),
);
const native = fileURLToPath(new URL("target/release/examples/native-replay", root));
const module = new WebAssembly.Module(wasm);
const engine = createRoundEngine(module);
const A = "1112345678999";
const B = "1122344567899";
const C = "1223344667778";
const D = "1223334455668";

function fixture(first, second, wall) {
  assert.equal(first.length, 13);
  assert.equal(second.length, 13);
  const used = Array(9).fill(0);
  const order = [];
  for (const digit of first + second + wall) {
    const rank = Number(digit) - 1;
    assert.ok(rank >= 0 && rank < 9 && used[rank] < 4);
    order.push(rank * 4 + used[rank]++);
  }
  for (let rank = 0; rank < 9; rank++) {
    for (let copy = used[rank]; copy < 4; copy++) order.push(rank * 4 + copy);
  }
  assert.equal(order.length, 36);
  return { order, dealer: 0, points: [100000, 100000], deposits: 0, honba: 0, actions: [] };
}

function nativeResponse(bytes, finalization = false) {
  const frame = Buffer.alloc(4 + bytes.length);
  frame.writeUInt32LE(bytes.length, 0);
  frame.set(bytes, 4);
  const child = spawnSync(native, finalization ? ["--finalize"] : [], {
    input: frame,
    maxBuffer: 1024 * 1024,
  });
  assert.equal(child.status, 0, child.stderr.toString());
  assert.ok(child.stdout.length >= 4);
  assert.equal(child.stdout.readUInt32LE(0), child.stdout.length - 4);
  return child.stdout.subarray(4);
}
function nativeReplay(bytes) {
  return JSON.parse(nativeResponse(bytes).toString("utf8"));
}

function finalizationBytes(points, deposits) {
  const bytes = new Uint8Array(10);
  const view = new DataView(bytes.buffer);
  points.forEach((point, index) => view.setInt32(index * 4, point, true));
  view.setUint16(8, deposits, true);
  return bytes;
}

function nativeFinalization(points, deposits) {
  return JSON.parse(nativeResponse(finalizationBytes(points, deposits), true).toString("utf8"));
}

function compare(request) {
  const bytes = encodeRequest(request);
  const actual = engine.run(request);
  assert.deepEqual(actual, engine.runBytes(bytes));
  assert.deepEqual(actual, nativeReplay(bytes));
  if (actual.status !== "error") {
    assert.equal(actual.inventory_valid, true);
    assert.equal(actual.points[0] + actual.points[1] + 1000 * actual.deposits, 200000);
  }
  return actual;
}

function rank(id) {
  return Math.floor(id / 4) + 1;
}
function selected(request, target) {
  return request.order.slice(13, 26).find((id) => rank(id) === target);
}
function withActions(request, actions) {
  return { ...request, actions };
}

function t02(first) {
  const request = fixture(first, C, first === A ? "6852345589" : "6851355899");
  const [six, eight] = request.order.slice(26);
  return withActions(request, [
    { seat: 0, kind: "discard", tile: six },
    { seat: 1, kind: "pass" },
    { seat: 1, kind: "discard", tile: eight },
    { seat: 0, kind: "pass" },
    { seat: 0, kind: "tsumo" },
  ]);
}

function t03(child) {
  const request = fixture(C, child, "5");
  return withActions(request, [
    { seat: 0, kind: "discard", tile: request.order[26] },
    { seat: 1, kind: "ron" },
  ]);
}

function t04(first, second, response) {
  const request = fixture(first, second, "5");
  const decision = { seat: 1, kind: response };
  if (response === "chi") decision.tiles = [selected(request, 3), selected(request, 6)];
  return withActions(request, [{ seat: 0, kind: "riichi", tile: request.order[26] }, decision]);
}

test("match finalization distributes deposits and detects bankruptcy in native and Wasm", () => {
  for (const [points, deposits, expected] of [
    [[100000, 99000], 1, { points: [101000, 99000], bankrupt: null }],
    [[101000, 98000], 1, { points: [102000, 98000], bankrupt: null }],
    [[97000, 101000], 2, { points: [97000, 103000], bankrupt: null }],
    [[99000, 99000], 2, { points: [100000, 100000], bankrupt: null }],
    [[0, 0], 200, { points: [100000, 100000], bankrupt: null }],
    [[0, 200000], 0, { points: [0, 200000], bankrupt: null }],
    [[-1000, 200000], 1, { points: [-1000, 201000], bankrupt: 0 }],
    [[200000, -1000], 1, { points: [201000, -1000], bankrupt: 1 }],
  ]) {
    const original = Object.freeze(points.slice());
    const actual = engine.finalize(original, deposits);
    assert.deepEqual(actual, expected);
    assert.deepEqual(actual, nativeFinalization(points, deposits));
    assert.deepEqual(original, points);
    assert.equal(actual.points[0] + actual.points[1], 200000);
    assert.deepEqual(engine.finalize(original, deposits), actual);
  }
});

test("T07: detect bankruptcy only after a chombo refunds the current riichi deposit", () => {
  for (const [initial, settled, expectedBankrupt] of [
    [48000, 0, null],
    [47000, -1000, 0],
  ]) {
    const request = fixture(A, C, "56");
    request.points = [initial, 199000 - initial];
    request.deposits = 1;
    request.honba = 2;
    request.actions = [
      { seat: 0, kind: "riichi", tile: request.order[26] },
      { seat: 1, kind: "pass" },
      { seat: 1, kind: "discard", tile: request.order[27] },
      { seat: 0, kind: "ron" },
    ];
    const beforePenalty = compare(withActions(request, request.actions.slice(0, -1)));
    assert.equal(beforePenalty.points[0], initial - 1000);
    assert.equal(beforePenalty.deposits, 2);
    const result = compare(request);
    assert.equal(result.status, "chombo");
    assert.equal(result.phase.outcome.offender, 0);
    assert.equal(result.points[0], settled);
    assert.equal(result.deposits, 1);
    const final = engine.finalize(result.points, result.deposits);
    assert.equal(final.bankrupt, expectedBankrupt);
    assert.deepEqual(final, nativeFinalization(result.points, result.deposits));
    assert.equal(final.points[0] + final.points[1], 200000);
    assert.equal(result.deposits, 1);
  }
});

test("finalization rejects inconsistent inputs without poisoning replay or later calls", () => {
  for (const [points, deposits] of [
    [[100000, 99000], 0],
    [[101000, 99000], 1],
    [[-1000, -1000], 202],
    [[-1000, 0], 201],
    [[99500, 99500], 1],
    [[100001, 99999], 0],
    [[-2147284000, 2147483000], 1],
  ]) {
    assert.deepEqual(nativeFinalization(points, deposits), {
      status: "error",
      error: "invalid_balances",
    });
    assert.throws(() => engine.finalize(points, deposits), RangeError);
  }
  for (const [points, deposits] of [
    [[100000], 0],
    [null, 0],
    [[100000, NaN], 0],
    [[100000, Infinity], 0],
    [[100000, 2147483648], 0],
    [[100000, 100000], -1],
    [[100000, 100000], 0.5],
    [[100000, 100000], 65536],
  ]) {
    assert.throws(() => engine.finalize(points, deposits), /Invalid/);
  }
  assert.deepEqual(engine.finalize([99000, 99000], 2), {
    points: [100000, 100000],
    bankrupt: null,
  });
  assert.equal(engine.run(fixture(A, C, "5")).status, "ongoing");
  assert.deepEqual(engine.runBytes(finalizationBytes([99000, 99000], 2)), {
    status: "error",
    error: "invalid_length",
  });
});

test("replay remains usable with a legacy Wasm module that lacks finalization", () => {
  const legacyBytes = Buffer.from(wasm);
  const exportOffset = legacyBytes.indexOf("chinitsu_finalize");
  assert.notEqual(exportOffset, -1);
  legacyBytes.write("chinitsu_obsolete", exportOffset, "ascii");
  const legacyEngine = createRoundEngine(new WebAssembly.Module(legacyBytes));
  const request = fixture(A, C, "5");
  assert.deepEqual(legacyEngine.run(request), engine.run(request));
  assert.throws(() => legacyEngine.finalize([100000, 100000], 0), /Missing Wasm finalization/);
  assert.deepEqual(legacyEngine.run(request), engine.run(request));
});

test("Wasm artifact exposes only the server replay and finalization functions", () => {
  assert.deepEqual(WebAssembly.Module.imports(module), [
    { module: "chinitsu_host", name: "read_word", kind: "function" },
    { module: "chinitsu_host", name: "write_word", kind: "function" },
  ]);
  assert.deepEqual(
    WebAssembly.Module.exports(module)
      .filter(({ kind }) => kind === "function")
      .sort((a, b) => a.name.localeCompare(b.name)),
    [
      { name: "chinitsu_finalize", kind: "function" },
      { name: "chinitsu_run", kind: "function" },
    ],
  );
});

test("T01: initial 13+13+10 deal, dealer draw and conservation", () => {
  const request = fixture(A, C, "6852345589");
  const actual = compare(request);
  assert.equal(new Set(request.order).size, 36);
  assert.deepEqual(
    Array.from({ length: 9 }, (_, i) => request.order.filter((id) => rank(id) === i + 1).length),
    Array(9).fill(4),
  );
  assert.equal(actual.status, "ongoing");
  assert.equal(actual.players[0].concealed.length, 13);
  assert.equal(actual.players[1].concealed.length, 13);
  assert.equal(actual.players[0].drawn, request.order[26]);
  assert.equal(actual.players[1].drawn, null);
  assert.equal(actual.wall_remaining, 9);
  assert.deepEqual(actual.phase, { kind: "discard", seat: 0, forbidden: Array(9).fill(false) });
});

test("T02: native and Wasm replay every prefix, winning tsumo versus invalid tsumo", () => {
  for (const [hand, winning] of [
    [A, true],
    [B, false],
  ]) {
    const request = t02(hand);
    for (let count = 0; count < request.actions.length; count++)
      compare(withActions(request, request.actions.slice(0, count)));
    const actual = compare(request);
    assert.equal(actual.status, winning ? "win_settled" : "chombo");
    assert.deepEqual(actual.points, winning ? [196000, 4000] : [52000, 148000]);
    if (winning) {
      assert.equal(actual.phase.outcome.scoring.payment, 96000);
      assert.deepEqual(actual.phase.outcome.scoring.yakuman, ["pure_nine_gates"]);
    } else {
      assert.equal(actual.phase.outcome.reason, "invalid_tsumo");
    }
  }
});

test("T03: native and Wasm agree on correct and incorrect ron", () => {
  for (const [hand, winning] of [
    [A, true],
    [B, false],
  ]) {
    const request = t03(hand);
    compare(withActions(request, request.actions.slice(0, 1)));
    const actual = compare(request);
    assert.equal(actual.status, winning ? "win_settled" : "chombo");
    assert.deepEqual(actual.points, winning ? [36000, 164000] : [132000, 68000]);
    if (winning) assert.equal(actual.phase.outcome.scoring.payment, 64000);
    else assert.equal(actual.phase.outcome.reason, "invalid_ron");
  }
});

test("T03: replay preserves discard furiten until a later ron", () => {
  const request = t02(A);
  request.actions.pop();
  request.actions.push(
    { seat: 0, kind: "discard", tile: request.order[28] },
    { seat: 1, kind: "pass" },
    { seat: 1, kind: "discard", tile: request.order[29] },
    { seat: 0, kind: "ron" },
  );
  const actual = compare(request);
  assert.equal(actual.status, "chombo");
  assert.equal(actual.phase.outcome.reason, "invalid_ron");
  assert.equal(actual.phase.outcome.offender, 0);
});

test("T04: ron takes priority; pass and false chi first judge riichi", () => {
  for (const first of [A, B]) {
    for (const second of [C, D]) {
      for (const response of ["ron", "pass", "chi"]) {
        const request = t04(first, second, response);
        const pending = compare(withActions(request, request.actions.slice(0, 1)));
        assert.equal(pending.phase.riichi_pending, true);
        assert.equal(pending.wall_remaining, 9);
        assert.deepEqual(pending.points, [100000, 100000]);
        assert.equal(pending.deposits, 0);
        const actual = compare(request);
        if (response === "ron" && second === C) {
          assert.equal(actual.status, "win_settled");
          assert.deepEqual(actual.phase.outcome.scoring, {
            kind: "normal",
            yaku: ["chinitsu"],
            han: 6,
            payment: 12000,
            deposits: 0,
            shape: {
              kind: "standard",
              pair: 7,
              melds: [
                [1, 2, 3],
                [2, 3, 4],
                [4, 5, 6],
                [6, 7, 8],
              ],
              winning: 2,
            },
          });
          assert.deepEqual(actual.points, [88000, 112000]);
        } else if (response === "ron") {
          assert.equal(actual.status, "chombo");
          assert.equal(actual.phase.outcome.reason, "invalid_ron");
          assert.equal(actual.phase.outcome.offender, 1);
        } else if (first === B) {
          assert.equal(actual.status, "chombo");
          assert.equal(actual.phase.outcome.reason, "noten_riichi");
          assert.equal(actual.phase.outcome.offender, 0);
          assert.equal(actual.wall_remaining, 9);
        } else if (response === "chi") {
          assert.equal(actual.status, "chombo");
          assert.equal(actual.phase.outcome.reason, "invalid_call");
          assert.equal(actual.phase.outcome.offender, 1);
          assert.equal(actual.deposits, 0);
          assert.deepEqual(actual.points, [132000, 68000]);
        } else {
          assert.equal(actual.status, "ongoing");
          assert.equal(actual.players[0].riichi, "double");
          assert.deepEqual(actual.points, [99000, 100000]);
          assert.equal(actual.deposits, 1);
          assert.equal(actual.wall_remaining, 8);
        }
      }
    }
  }
});

test("valid chi and exhaustive draw expose the supported, non-settled states", () => {
  const call = t04(A, C, "chi");
  call.actions[1].tiles = [selected(call, 3), selected(call, 4)];
  const claimed = compare(call);
  assert.equal(claimed.status, "ongoing");
  assert.equal(claimed.players[0].river[0].claimed, true);
  assert.equal(claimed.players[1].melds[0].kind, "chi");
  assert.deepEqual(claimed.phase.forbidden, [
    false,
    true,
    false,
    false,
    true,
    false,
    false,
    false,
    false,
  ]);

  const request = fixture(A, C, "6852345589");
  for (let i = 0; i < 10; i++) {
    const actor = i % 2;
    request.actions.push({ seat: actor, kind: "discard", tile: request.order[26 + i] });
    request.actions.push({ seat: 1 - actor, kind: "pass" });
    compare(withActions(request, request.actions.slice()));
  }
  const drawn = compare(request);
  assert.equal(drawn.status, "draw_pending");
  assert.equal(drawn.phase.outcome.kind, "exhaustive_draw");
  assert.deepEqual(drawn.points, [100000, 100000]);
  assert.equal(drawn.wall_remaining, 0);
});

test("T08/T15: only fixed declarations settle a draw and determine the next hand", () => {
  for (const [first, wall] of [
    [A, "2456777889"],
    [B, "1567778899"],
  ]) {
    const request = fixture(first, D, wall);
    request.match = { mode: "east", handNumber: 2 };
    request.honba = 65536;
    for (let i = 0; i < 10; i++) {
      request.actions.push({ seat: i % 2, kind: "discard", tile: request.order[26 + i] });
      request.actions.push({ seat: 1 - (i % 2), kind: "pass" });
    }
    assert.equal(compare(request).status, "draw_pending");
    request.match.declarations = [true, true];
    const result = compare(request);
    assert.equal(result.status, "draw_settled");
    assert.deepEqual(result.points, first === A ? [132000, 68000] : [84000, 116000]);
    assert.deepEqual(result.phase.outcome.offenders, first === A ? [1] : [0, 1]);
    assert.deepEqual(result.progress, { kind: "next", dealer: 0, handNumber: 2, honba: 65536 });
    request.match.declarations = [true, false];
    if (first === A) {
      assert.deepEqual(compare(request).progress, {
        kind: "finished",
        winner: 0,
        reason: "scheduled",
      });
      request.match.mode = "half";
      assert.deepEqual(compare(request).progress, {
        kind: "next",
        dealer: 0,
        handNumber: 2,
        honba: 65537,
      });
    }
    request.actions.pop();
    assert.equal(compare(request).error, "invalid_declarations");
  }
});

test("reject non-thousand opening balances before the first decision", () => {
  assert.equal(
    compare({ ...fixture(A, D, ""), points: [100001, 99999] }).error,
    "invalid_balances",
  );
});

for (const [handNumber, honba] of [
  [1, 2146803],
  [Number.MAX_SAFE_INTEGER, 0],
]) {
  test(`never promise an unrepresentable next hand after ${handNumber}/${honba}`, () => {
    const request = fixture(A, D, "2456777889");
    request.match = { mode: "deathmatch", handNumber, declarations: [false, false] };
    request.honba = honba;
    for (let i = 0; i < 10; i++) {
      request.actions.push({ seat: i % 2, kind: "discard", tile: request.order[26 + i] });
      request.actions.push({ seat: 1 - (i % 2), kind: "pass" });
    }
    assert.equal(compare(request).error, "invalid_progress");
    if (honba) request.honba--;
    else request.match.handNumber--;
    const { progress } = compare(request);
    assert.equal(progress.kind, "next");
    const next = {
      ...request,
      actions: [],
      dealer: progress.dealer,
      honba: progress.honba,
      match: { mode: "deathmatch", handNumber: progress.handNumber },
    };
    assert.equal(compare(next).status, "ongoing");
  });
}

test("second-seat dealer and carried deposits retain their scoring semantics", () => {
  const request = fixture(C, A, "5");
  request.dealer = 1;
  request.points = [100000, 99000];
  request.deposits = 1;
  request.honba = 2;
  request.actions = [{ seat: 1, kind: "tsumo" }];
  const actual = compare(request);
  assert.equal(actual.status, "win_settled");
  assert.deepEqual(actual.points, [-46000, 246000]);
  assert.deepEqual(actual.phase.outcome.scoring, {
    kind: "yakuman",
    yakuman: ["heavenly_hand", "pure_nine_gates"],
    shape: {
      kind: "standard",
      pair: 5,
      melds: [
        [1, 1, 1],
        [2, 3, 4],
        [6, 7, 8],
        [9, 9, 9],
      ],
      winning: "pair",
    },
    multiplier: 3,
    payment: 146000,
    deposits: 1000,
  });
});

test("seven pairs and T19 competing decompositions preserve the winning assignment", () => {
  for (const [hand, tile, yaku, shape] of [
    [
      "1122445566889",
      "9",
      ["chiitoitsu", "chinitsu"],
      { kind: "seven_pairs", pairs: [1, 2, 4, 5, 6, 8, 9], winning_pair: 6 },
    ],
    [
      "1122334455667",
      "7",
      ["pinfu", "ryanpeikou", "chinitsu"],
      {
        kind: "standard",
        pair: 1,
        melds: [
          [2, 3, 4],
          [2, 3, 4],
          [5, 6, 7],
          [5, 6, 7],
        ],
        winning: 2,
      },
    ],
  ]) {
    const request = fixture("1122334455667", hand, tile);
    request.actions.push(
      { seat: 0, kind: "discard", tile: request.order[26] },
      { seat: 1, kind: "ron" },
    );
    const result = compare(request);
    assert.equal(result.status, "win_settled");
    assert.deepEqual(result.phase.outcome.scoring.yaku, yaku);
    assert.deepEqual(result.phase.outcome.scoring.shape, shape);
    assert.deepEqual(result.points, [84000, 116000]);
  }
});

test("T01/T19: four closed kans consume the tail, preserve all tiles and pay four yakuman", () => {
  const request = fixture("2222333344446", "1111555577778", "6899998866");
  const { order, actions } = request;
  for (const [i, tiles] of [
    order.slice(0, 4),
    order.slice(4, 8),
    order.slice(8, 12),
    [order[12], order[26], order[35], order[34]],
  ].entries()) {
    actions.push({ seat: 0, kind: "closed_kan", tiles });
    const state = compare(request);
    assert.equal(state.status, "ongoing");
    assert.equal(state.wall_remaining, 8 - i);
    assert.equal(state.players[0].drawn, order[35 - i]);
    assert.deepEqual(state.players[0].melds[i], { kind: "closed_kan", tiles });
  }
  actions.push({ seat: 0, kind: "tsumo" });
  const result = compare(request);
  assert.deepEqual(result.points, [292000, -92000]);
  assert.equal(engine.finalize(result.points, result.deposits).bankrupt, 1);
  assert.deepEqual(result.phase.outcome.scoring, {
    kind: "yakuman",
    yakuman: ["suukantsu", "all_green", "four_concealed_triplets_single_wait"],
    multiplier: 4,
    payment: 192000,
    deposits: 0,
    shape: {
      kind: "standard",
      pair: 8,
      melds: [
        [2, 2, 2],
        [3, 3, 3],
        [4, 4, 4],
        [6, 6, 6],
      ],
      winning: "pair",
    },
  });
});

test("T04/T05: open kan resolves only after the riichi judgement", () => {
  for (const first of [A, B]) {
    const request = fixture(first, C, "5");
    request.actions.push(
      { seat: 0, kind: "riichi", tile: request.order[26] },
      { seat: 1, kind: "open_kan", tiles: request.order.slice(13, 16) },
    );
    const result = compare(request);
    assert.equal(result.phase.outcome.reason, first === A ? "invalid_kan" : "noten_riichi");
    assert.equal(result.deposits, 0);
    assert.equal(result.wall_remaining, 9);
  }
  const request = fixture("1223344667788", "1112555678899", "5932346794");
  const tiles = request.order.slice(17, 20);
  const tile = request.order[26];
  request.actions.push({ seat: 0, kind: "riichi", tile }, { seat: 1, kind: "open_kan", tiles });
  const result = compare(request);
  assert.equal(result.players[0].river[0].claimed, true);
  assert.deepEqual(result.players[1].melds, [{ kind: "open_kan", tiles: [tile, ...tiles] }]);
  assert.equal(result.players[1].drawn, request.order[35]);
  assert.equal(result.deposits, 1);
  request.actions.push(
    { seat: 1, kind: "discard", tile: request.order[35] },
    { seat: 0, kind: "ron" },
  );
  assert.ok(!compare(request).phase.outcome.scoring.yaku.includes("ippatsu"));
});

test("T05: the same waits alone do not authorize a post-riichi closed kan", () => {
  for (const first of ["1113444566789", "1112223335556"]) {
    const request = fixture(first, "2345677788899", "691");
    const { order } = request;
    request.actions.push(
      { seat: 0, kind: "riichi", tile: order[26] },
      { seat: 1, kind: "pass" },
      { seat: 1, kind: "discard", tile: order[27] },
      { seat: 0, kind: "pass" },
      { seat: 0, kind: "closed_kan", tiles: [...order.slice(0, 3), order[28]] },
    );
    const state = compare(request);
    if (first === "1113444566789") {
      assert.equal(state.players[0].drawn, order[35]);
      assert.equal(state.players[0].riichi, "double");
    } else {
      assert.equal(state.phase.outcome.reason, "invalid_kan");
      assert.equal(state.wall_remaining, 7);
      assert.equal(state.deposits, 0);
    }
  }
});

test("T05/T18: a robbed tile matches the responder's claimed discard, so ron is furiten", () => {
  const request = fixture("1223344446788", "1112555678899", "593");
  const { order, actions } = request;
  actions.push(
    { seat: 0, kind: "discard", tile: order[26] },
    { seat: 1, kind: "pon", tiles: order.slice(17, 19) },
    { seat: 1, kind: "discard", tile: order[25] },
    { seat: 0, kind: "pass" },
    { seat: 0, kind: "discard", tile: order[27] },
    { seat: 1, kind: "pass" },
  );
  const before = compare(request);
  const added = { seat: 1, kind: "added_kan", tile: order[19], pon: 0 };
  const wrong = compare(withActions(request, [...actions, { ...added, tile: order[28] }]));
  assert.equal(wrong.phase.outcome.reason, "invalid_kan");
  actions.push(added);
  const pending = compare(request);
  assert.deepEqual(pending.phase, { kind: "rob_kan", declarer: 1, tile: order[19], pon: 0 });
  assert.deepEqual(pending.players, before.players);
  assert.equal(pending.wall_remaining, 7);
  const ron = compare(withActions(request, [...actions, { seat: 0, kind: "ron" }]));
  assert.equal(ron.phase.outcome.reason, "invalid_ron");
  assert.equal(ron.phase.outcome.offender, 0);
  assert.deepEqual(ron.players, before.players);
  assert.equal(ron.wall_remaining, 7);
  actions.push({ seat: 0, kind: "pass" });
  const passed = compare(request);
  assert.equal(passed.players[1].drawn, order[35]);
  assert.equal(passed.players[0].drawn, null);
  assert.deepEqual(passed.players[1].melds, [
    { kind: "added_kan", tiles: [order[26], ...order.slice(17, 20)] },
  ]);
  actions.push({ seat: 1, kind: "discard", tile: selected(request, 8) }, { seat: 0, kind: "ron" });
  assert.equal(compare(request).phase.outcome.reason, "invalid_ron");
});

test("added kan can target the second meld and use the latest draw", () => {
  const request = fixture("1223344667788", "1232556788999", "1595");
  const { order, actions } = request;
  actions.push(
    { seat: 0, kind: "discard", tile: order[26] },
    { seat: 1, kind: "chi", tiles: order.slice(14, 16) },
    { seat: 1, kind: "discard", tile: order[25] },
    { seat: 0, kind: "pass" },
    { seat: 0, kind: "discard", tile: order[27] },
    { seat: 1, kind: "pon", tiles: order.slice(17, 19) },
    { seat: 1, kind: "discard", tile: order[24] },
    { seat: 0, kind: "pass" },
    { seat: 0, kind: "discard", tile: order[28] },
    { seat: 1, kind: "pass" },
    { seat: 1, kind: "added_kan", tile: order[29], pon: 1 },
  );
  assert.deepEqual(compare(request).phase, {
    kind: "rob_kan",
    declarer: 1,
    tile: order[29],
    pon: 1,
  });
  actions.push({ seat: 0, kind: "pass" });
  const result = compare(request);
  assert.deepEqual(
    result.players[1].melds.map((m) => m.kind),
    ["chi", "added_kan"],
  );
  assert.equal(result.players[1].drawn, order[35]);
});

test("T19: three kans and the final rinshan/houtei boundary", () => {
  const three = fixture("1111222233334", "5556667777888", "4489999654");
  for (let i = 0; i < 12; i += 4) {
    three.actions.push({ seat: 0, kind: "closed_kan", tiles: three.order.slice(i, i + 4) });
  }
  three.actions.push({ seat: 0, kind: "tsumo" });
  const score = compare(three).phase.outcome.scoring;
  assert.deepEqual(score.yaku, ["menzen_tsumo", "rinshan", "sanankou", "sankantsu", "chinitsu"]);
  assert.equal(score.han, 12);
  assert.equal(score.payment, 36000);
  const request = fixture("1111234567899", "2223334456789", "4658587967");
  const { order, actions } = request;
  for (let i = 0; i < 8; i++) {
    actions.push(
      { seat: i % 2, kind: "discard", tile: order[26 + i] },
      { seat: 1 - (i % 2), kind: "pass" },
    );
  }
  actions.push({ seat: 0, kind: "closed_kan", tiles: order.slice(0, 4) });
  assert.equal(compare(request).wall_remaining, 0);
  const win = compare(withActions(request, [...actions, { seat: 0, kind: "tsumo" }]));
  assert.ok(win.phase.outcome.scoring.yaku.includes("rinshan"));
  assert.ok(!win.phase.outcome.scoring.yaku.includes("haitei"));
  actions.push({ seat: 0, kind: "discard", tile: order[35] }, { seat: 1, kind: "ron" });
  assert.ok(compare(request).phase.outcome.scoring.yaku.includes("houtei"));
});

test("version 1 remains readable; version 2 rejects malformed kan records", () => {
  const request = fixture(C, A, "5");
  const legacy = Uint8Array.from([
    1,
    ...request.order,
    0,
    160,
    134,
    1,
    0,
    160,
    134,
    1,
    0,
    0,
    0,
    0,
    0,
    2,
    0,
    0,
    request.order[26],
    255,
    1,
    3,
    255,
    255,
  ]);
  assert.deepEqual(encodeRequest(t03(A)), legacy);
  assert.deepEqual(engine.runBytes(legacy), nativeReplay(legacy));
  assert.equal(engine.runBytes(legacy).status, "win_settled");
  const action = { seat: 0, kind: "closed_kan", tiles: request.order.slice(0, 4) };
  const bytes = encodeRequest(withActions(request, [action]));
  assert.equal(bytes[0], 2);
  assert.equal(bytes.length, 57);
  for (const [record, error] of [
    [[0, 8, 0, 1, 2], "invalid_length"],
    [[0, 7, 0, 1, 2, 3], "invalid_action_encoding"],
    [[0, 9, 0, 4, 255, 255], "invalid_action_encoding"],
    [[0, 8, 0, 1, 2, 36], "invalid_tile"],
    [[0, 8, ...action.tiles.slice(0, 3), action.tiles[1]], "duplicate_tile"],
  ]) {
    const input = Uint8Array.from([...bytes.slice(0, 51), ...record]);
    const result = engine.runBytes(input);
    assert.deepEqual(result, nativeReplay(input));
    assert.equal(result.error, error);
  }
  assert.throws(
    () => encodeRequest(withActions(request, [{ ...action, tiles: [1, 2, 3] }])),
    TypeError,
  );
  assert.throws(
    () => encodeRequest(withActions(request, [{ seat: 0, kind: "added_kan", tile: 1, pon: -1 }])),
    RangeError,
  );
});

test("fixed ABI vectors encode and replay versions 1, 2 and 3", () => {
  const order = Array.from({ length: 36 }, (_, i) => i);
  const orderBytes = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20212223";
  const forbidden = Array(9).fill(false);
  // Hex groups follow wire fields; each action record includes its reserved bytes.
  function vector(hex) {
    return Uint8Array.from(Buffer.from(hex.join("").replaceAll(" ", ""), "hex"));
  }
  function check(request, hex, expected) {
    const bytes = vector(hex);
    assert.deepEqual(encodeRequest(request), bytes);
    const actual = engine.runBytes(bytes);
    assert.deepEqual(actual, nativeReplay(bytes));
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(actual[key], value, key);
    return actual;
  }

  const legacy = check(
    {
      order,
      dealer: 1,
      points: [96000, 101000],
      deposits: 3,
      honba: 258,
      actions: [
        { seat: 1, kind: "discard", tile: 26 },
        { seat: 0, kind: "pass" },
      ],
    },
    ["01", orderBytes, "01 00770100 888a0100 0300 0201 02", "01001aff 0004ffff"],
    {
      status: "ongoing",
      points: [96000, 101000],
      deposits: 3,
      wall_remaining: 8,
      inventory_valid: true,
      phase: { kind: "discard", seat: 0, forbidden },
    },
  );
  assert.equal(legacy.players[0].drawn, 27);
  assert.deepEqual(legacy.players[1].river, [{ tile: 26, claimed: false }]);
  assert.equal(Object.hasOwn(legacy, "progress"), false);

  const closed = check(
    {
      order,
      dealer: 0,
      points: [99000, 100000],
      deposits: 1,
      honba: 513,
      actions: [
        { seat: 0, kind: "closed_kan", tiles: [0, 1, 2, 3] },
        { seat: 0, kind: "discard", tile: 35 },
        { seat: 1, kind: "pass" },
      ],
    },
    [
      "02",
      orderBytes,
      "00 b8820100 a0860100 0100 0102 03",
      "000800010203 000023ffffff 0104ffffffff",
    ],
    {
      status: "ongoing",
      points: [99000, 100000],
      deposits: 1,
      wall_remaining: 7,
      inventory_valid: true,
      phase: { kind: "discard", seat: 1, forbidden },
    },
  );
  assert.deepEqual(closed.players[0].melds, [{ kind: "closed_kan", tiles: [0, 1, 2, 3] }]);
  assert.equal(closed.players[1].drawn, 27);
  assert.equal(Object.hasOwn(closed, "progress"), false);

  const addedRequest = fixture("1223344667788", "1232556788999", "1595");
  addedRequest.actions = [
    { seat: 0, kind: "discard", tile: 2 },
    { seat: 1, kind: "chi", tiles: [6, 10] },
    { seat: 1, kind: "discard", tile: 34 },
    { seat: 0, kind: "pass" },
    { seat: 0, kind: "discard", tile: 18 },
    { seat: 1, kind: "pon", tiles: [16, 17] },
    { seat: 1, kind: "discard", tile: 33 },
    { seat: 0, kind: "pass" },
    { seat: 0, kind: "discard", tile: 35 },
    { seat: 1, kind: "pass" },
    { seat: 1, kind: "added_kan", tile: 19, pon: 1 },
  ];
  const added = check(
    addedRequest,
    [
      "02",
      "00040508090c0d141518191c1d01060a071011161a1e1f20212202122313030b0e0f171b",
      "00 a0860100 a0860100 0000 0000 0b",
      "000002ffffff 0105060affff 010022ffffff 0004ffffffff",
      "000012ffffff 01061011ffff 010021ffffff 0004ffffffff",
      "000023ffffff 0104ffffffff 01091301ffff",
    ],
    {
      status: "ongoing",
      points: [100000, 100000],
      deposits: 0,
      wall_remaining: 6,
      inventory_valid: true,
      phase: { kind: "rob_kan", declarer: 1, tile: 19, pon: 1 },
    },
  );
  assert.deepEqual(added.players[1].melds, [
    { kind: "chi", tiles: [2, 6, 10] },
    { kind: "pon", tiles: [18, 16, 17] },
  ]);
  assert.equal(Object.hasOwn(added, "progress"), false);

  const match = {
    order,
    dealer: 0,
    points: [100000, 100000],
    deposits: 0,
    honba: 0x010203,
    actions: [],
  };
  const halfHeader = [
    "03",
    orderBytes,
    "00 a0860100 a0860100 0000 03020100 02 0400000000000000 ff",
  ];
  const pending = check(
    { ...match, match: { mode: "half", handNumber: 4 } },
    [...halfHeader, "00"],
    {
      status: "ongoing",
      points: [100000, 100000],
      deposits: 0,
      wall_remaining: 9,
      inventory_valid: true,
      phase: { kind: "discard", seat: 0, forbidden },
    },
  );
  assert.equal(pending.players[0].drawn, 26);

  for (const [record, error, index] of [
    ["00001affff00", "invalid_action_encoding", 0],
    ["00001aff", "invalid_length", undefined],
  ]) {
    const bytes = vector([...halfHeader, "01", record]);
    const expected = {
      status: "error",
      error,
      ...(index === undefined ? {} : { action_index: index }),
    };
    assert.deepEqual(engine.runBytes(bytes), expected);
    assert.deepEqual(nativeReplay(bytes), expected);
  }

  const actions = [];
  for (let i = 0; i < 10; i++) {
    actions.push({ seat: i % 2, kind: "discard", tile: 26 + i });
    actions.push({ seat: 1 - (i % 2), kind: "pass" });
  }
  check(
    {
      ...match,
      actions,
      match: { mode: "deathmatch", handNumber: 0x0102030405, declarations: [true, false] },
    },
    [
      "03",
      orderBytes,
      "00 a0860100 a0860100 0000 03020100 00",
      "0504030201000000 01 14",
      "00001affffff 0104ffffffff 01001bffffff 0004ffffffff",
      "00001cffffff 0104ffffffff 01001dffffff 0004ffffffff",
      "00001effffff 0104ffffffff 01001fffffff 0004ffffffff",
      "000020ffffff 0104ffffffff 010021ffffff 0004ffffffff",
      "000022ffffff 0104ffffffff 010023ffffff 0004ffffffff",
    ],
    {
      status: "draw_settled",
      points: [103000, 97000],
      deposits: 0,
      wall_remaining: 0,
      inventory_valid: true,
      phase: {
        kind: "ended",
        outcome: { kind: "draw", declared: [true, false], offenders: [], delta: [3000, -3000] },
      },
      progress: { kind: "next", dealer: 0, handNumber: 0x0102030405, honba: 0x010204 },
    },
  );
});

test("bad input is rejected without creating a chombo or partial result", () => {
  const request = fixture(A, C, "5");
  const invalid = [
    [new Uint8Array(), "invalid_length", undefined],
    [Uint8Array.from([1, ...new Uint8Array(307)]), "invalid_length", undefined],
    [Uint8Array.from([2, ...new Uint8Array(435)]), "invalid_length", undefined],
    [Uint8Array.from([3, ...new Uint8Array(447)]), "invalid_length", undefined],
    [Uint8Array.from([4, ...encodeRequest(request).slice(1)]), "unsupported_version", undefined],
    [Uint8Array.from([3, ...encodeRequest(request).slice(1)]), "invalid_length", undefined],
    [
      encodeRequest({ ...request, order: [36, ...request.order.slice(1)] }),
      "invalid_tile",
      undefined,
    ],
    [
      encodeRequest({ ...request, order: [request.order[1], ...request.order.slice(1)] }),
      "invalid_deal",
      undefined,
    ],
    [encodeRequest({ ...request, points: [1, 2] }), "invalid_balances", undefined],
    [encodeRequest(withActions(request, [{ seat: 1, kind: "tsumo" }])), "wrong_seat_or_phase", 0],
    [
      encodeRequest(withActions(request, [{ seat: 0, kind: "discard", tile: request.order[13] }])),
      "tile_not_owned",
      0,
    ],
    [
      encodeRequest(withActions(request, [{ seat: 0, kind: "discard", tile: 36 }])),
      "invalid_tile",
      0,
    ],
  ];
  for (const [offset, value, reason] of [
    [52, 3, "invalid_mode"],
    [53, 3, "invalid_hand"],
    [61, 4, "invalid_declarations"],
  ]) {
    const bytes = encodeRequest({ ...request, match: { mode: "east", handNumber: 1 } });
    bytes[offset] = value;
    invalid.push([bytes, reason, undefined]);
  }
  const chi = t04(A, C, "chi");
  chi.actions[1].tiles = [selected(chi, 3), selected(chi, 3)];
  invalid.push([encodeRequest(chi), "duplicate_tile", 1]);
  const malformed = encodeRequest(request);
  malformed[37] = 2;
  invalid.push([malformed, "invalid_seat", undefined]);
  const count = encodeRequest(request);
  count[50] = 65;
  invalid.push([count, "invalid_length", undefined]);
  const trailing = Uint8Array.from([...encodeRequest(request), 0]);
  invalid.push([trailing, "invalid_length", undefined]);
  const maximum = new Uint8Array(51 + 64 * 4);
  maximum.set(encodeRequest(request));
  maximum[50] = 64;
  for (let i = 0; i < 64; i++) maximum.set([1, 4, 255, 255], 51 + i * 4);
  invalid.push([maximum, "wrong_seat_or_phase", 0]);
  const badAction = encodeRequest(withActions(request, [{ seat: 0, kind: "tsumo" }]));
  badAction[53] = 0;
  invalid.push([badAction, "invalid_action_encoding", 0]);
  for (const [bytes, expected, index] of invalid) {
    const actual = engine.runBytes(bytes);
    assert.deepEqual(actual, nativeReplay(bytes));
    assert.deepEqual(actual, {
      status: "error",
      error: expected,
      ...(index === undefined ? {} : { action_index: index }),
    });
  }
  assert.throws(
    () => encodeRequest({ ...request, order: [256, ...request.order.slice(1)] }),
    RangeError,
  );
  assert.throws(
    () => encodeRequest(withActions(request, Array(65).fill({ seat: 0, kind: "pass" }))),
    TypeError,
  );
  for (const actions of [Array(1), [{ seat: 0, kind: ["tsumo"] }]]) {
    assert.throws(() => engine.run(withActions(request, actions)), TypeError);
  }
  assert.throws(() => engine.runBytes(new Uint8Array(new SharedArrayBuffer(51))), TypeError);
  assert.equal(engine.run(request).status, "ongoing");
  assert.deepEqual(createRoundEngine(module).run(request), engine.run(request));
});

test("deterministically mutated requests agree without trapping", () => {
  const original = encodeRequest(t04(A, C, "chi"));
  let random = 0x9347a5c2;
  for (let i = 0; i < 120; i++) {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    const bytes =
      i % 2 === 0 ? original.slice() : original.slice(0, random % (original.length + 1));
    if (bytes.length) {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
      bytes[random % bytes.length] = random >>> 24;
    }
    assert.deepEqual(engine.runBytes(bytes), nativeReplay(bytes));
  }
});

test("transfer-inclusive latency of representative server-side calls", () => {
  const exhausted = fixture(A, C, "6852345589");
  for (let i = 0; i < 10; i++) {
    const actor = i % 2;
    exhausted.actions.push({ seat: actor, kind: "discard", tile: exhausted.order[26 + i] });
    exhausted.actions.push({ seat: 1 - actor, kind: "pass" });
  }
  const cases = [
    ["T01 deal", fixture(A, C, "6852345589")],
    ["T02 tsumo", t02(A)],
    ["T03 ron", t03(A)],
    ["T04 false chi", t04(A, C, "chi")],
    ["20-action draw", exhausted],
  ];
  const samples = 1000;
  const warmup = 200;
  console.log(
    `Latency: Node ${process.version}, ${process.platform}/${process.arch}, ${os.cpus()[0]?.model}, Wasm ${wasm.length} bytes, ${warmup} warmups + ${samples} samples/case`,
  );
  for (const [name, request] of cases) {
    for (let i = 0; i < warmup; i++) engine.run(request);
    const times = [];
    for (let i = 0; i < samples; i++) {
      const start = performance.now();
      engine.run(request);
      times.push((performance.now() - start) * 1000);
    }
    times.sort((a, b) => a - b);
    const percentile = (p) => times[Math.ceil(p * times.length) - 1].toFixed(1);
    const input = encodeRequest(request);
    const outputBytes = nativeResponse(input).length;
    console.log(
      `${name}: input ${input.length} B, native JSON ${outputBytes} B, p50 ${percentile(0.5)} us, p95 ${percentile(0.95)} us, max ${times.at(-1).toFixed(1)} us`,
    );
  }
});
