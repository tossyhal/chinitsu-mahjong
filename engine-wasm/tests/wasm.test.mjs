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

test("bad input is rejected without creating a chombo or partial result", () => {
  const request = fixture(A, C, "5");
  const invalid = [
    [new Uint8Array(), "invalid_length", undefined],
    [new Uint8Array(308), "invalid_length", undefined],
    [Uint8Array.from([2, ...encodeRequest(request).slice(1)]), "unsupported_version", undefined],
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
