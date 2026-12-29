import assert from "node:assert/strict";
import test from "node:test";
import type { RoundState, Scoring } from "../../engine-wasm/src/bridge.ts";
import type { Seat } from "./deadlines.ts";
import { seatView } from "./seat-view.ts";

const A = "1112345678999";
const B = "1122344567899";
const C = "1223344667778";
const D = "1223334455668";
const seats: Seat[] = ["A", "B"];
const tileIds = Array.from({ length: 36 }, (_, i) => (100 - i).toString(16).padStart(32, "a"));
const context = { dealer: "A", honba: 0, tileIds } as const;

function deal(first: string, second: string, draws: string) {
  const wall = Array.from({ length: 36 }, (_, i) => i);
  function take(digits: string, last = false) {
    return Array.from(digits, (digit) => {
      const matches = (id: number) => Math.floor(id / 4) + 1 === Number(digit);
      const index = last ? wall.findLastIndex(matches) : wall.findIndex(matches);
      assert.notEqual(index, -1);
      return wall.splice(index, 1)[0];
    });
  }
  function player(digits: string, last: boolean): RoundState["players"][number] {
    assert.equal(digits.length, 13);
    return { concealed: take(digits, last), drawn: null, river: [], melds: [], riichi: null };
  }
  const players: RoundState["players"] = [player(first, false), player(second, true)];
  const tiles = take(draws);
  const points: [number, number] = [100000, 100000];
  const base = { points, deposits: 0, wall_remaining: wall.length, inventory_valid: true, players };
  return { base, tiles, wall };
}

function discard(seat: 0 | 1) {
  return { kind: "discard", seat, forbidden: Array(9).fill(false) } as const;
}

test("T01/T12 親がどちらでも実牌IDとツモ牌は本人限定。再構成後も同じ表示", () => {
  for (const dealer of seats) {
    const { base, tiles } = deal(A, C, "5");
    const index = dealer === "A" ? 0 : 1;
    const own = base.players[index];
    own.drawn = tiles[0];
    own.concealed.reverse();
    const state: RoundState = { ...base, status: "ongoing", phase: discard(index) };
    const before = structuredClone(state);
    for (const seat of seats) {
      const config = { ...context, dealer };
      const view = seatView(state, seat, config);
      assert.equal(view.status, "ongoing");
      const player = base.players[seat === "A" ? 0 : 1];
      const hand = player.concealed.map((id) => ({
        rank: Math.floor(id / 4) + 1,
        id: tileIds[id],
      }));
      hand.sort((x, y) => x.rank - y.rank || x.id.localeCompare(y.id));
      const common = { points: 100000, river: [], melds: [], riichi: null };
      assert.deepEqual(view, {
        status: "ongoing",
        seat,
        dealer,
        honba: 0,
        deposits: 0,
        wallRemaining: 9,
        players: {
          A: { ...common, handCount: dealer === "A" ? 14 : 13 },
          B: { ...common, handCount: dealer === "B" ? 14 : 13 },
        },
        phase: { kind: "discard", seat: dealer },
        hand: {
          concealed: hand,
          drawn: seat === dealer ? { rank: 5, id: tileIds[tiles[0]] } : null,
        },
      });
      assert.deepEqual(seatView(structuredClone(state), seat, config), view);
    }
    assert.deepEqual(state, before);
  }
});

function t02(first: string): RoundState {
  const {
    base,
    tiles: [six, eight, five],
  } = deal(first, C, "685");
  base.players[0].river.push({ tile: six, claimed: false });
  base.players[1].river.push({ tile: eight, claimed: false });
  base.players[0].drawn = five;
  return { ...base, status: "ongoing", phase: discard(0) };
}

function response(first: string, second: string, riichi: boolean): RoundState {
  const {
    base,
    tiles: [tile],
  } = deal(first, second, "5");
  base.players[0].river.push({ tile, claimed: false });
  return {
    ...base,
    status: "ongoing",
    phase: { kind: "response", discarder: 0, tile, riichi_pending: riichi },
  };
}

function contrast(left: RoundState, right: RoundState, changed: Seat) {
  for (const seat of seats) {
    const a = seatView(left, seat, context);
    const b = seatView(right, seat, context);
    assert.equal(a.status, "ongoing");
    assert.equal(b.status, "ongoing");
    assert.equal(Buffer.byteLength(JSON.stringify(a)), Buffer.byteLength(JSON.stringify(b)));
    if (seat === changed) {
      assert.notDeepEqual(a.hand, b.hand);
      assert.deepEqual({ ...a, hand: b.hand }, b);
    } else {
      assert.equal(JSON.stringify(a), JSON.stringify(b));
    }
  }
}

test("T02/T03/T04 ツモ・ロン・リーチ裁定前は本人の牌以外のJSONと全体のバイト長が一致", () => {
  contrast(t02(A), t02(B), "A");
  contrast(response(C, A, false), response(C, B, false), "B");
  for (const child of [C, D]) {
    contrast(response(A, child, true), response(B, child, true), "A");
  }
  for (const parent of [A, B]) {
    contrast(response(parent, C, true), response(parent, D, true), "B");
    const view = seatView(response(parent, C, true), "B", context);
    assert.equal(view.status, "ongoing");
    assert.deepEqual(view.phase, {
      kind: "response",
      discarder: "A",
      rank: 5,
      riichiPending: true,
    });
    assert.equal(view.players.A.riichi, null);
    assert.equal(view.deposits, 0);
  }
});

test("T03/T12 見送り後の両席の表示にフリテン・候補・未知の属性を含めない", () => {
  const clean = t02(A);
  const state = structuredClone(clean);
  const extras = {
    wall: [3, 8],
    seed: "secret",
    error: "secret",
    furiten: true,
    candidates: [1],
    missed: true,
  };
  Object.assign(state, extras);
  Object.assign(state.phase, extras, { forbidden: Array(9).fill(true) });
  for (const player of state.players) {
    Object.assign(player, extras);
    Object.assign(player.river[0], extras);
  }
  for (const seat of seats) {
    const actual = seatView(state, seat, context);
    assert.equal(JSON.stringify(actual), JSON.stringify(seatView(clean, seat, context)));
    assert.deepEqual(actual.players.A.river, [{ rank: 6, claimed: false }]);
    assert.deepEqual(actual.players.B.river, [{ rank: 8, claimed: false }]);
  }
});

test("T12 同種の手出しとツモ切りでは相手の応答画面が同一", () => {
  const state = response(A, C, false);
  const expected = seatView(state, "B", context);
  assert.equal(state.status, "ongoing");
  assert.equal(state.phase.kind, "response");
  const a = state.players[0];
  const index = a.concealed.findIndex((id) => Math.floor(id / 4) === 4);
  assert.notEqual(index, -1);
  const fromHand = a.concealed[index];
  a.concealed[index] = state.phase.tile;
  state.phase.tile = fromHand;
  a.river[0].tile = fromHand;
  assert.equal(JSON.stringify(seatView(state, "B", context)), JSON.stringify(expected));
});

test("T12 鳴いた実牌・選択順が違っても河と面子に牌種だけを表示", () => {
  const state = response(C, A, false);
  const [a, b] = state.players;
  const discard5 = a.river[0].tile;
  a.river[0].claimed = true;
  const selected = b.concealed.splice(4, 2);
  b.melds.push({ kind: "chi", tiles: [discard5, ...selected] });
  Object.assign(b.melds[0], { selected, position: 3 });
  const called: RoundState = { ...state, status: "ongoing", phase: discard(1) };
  const before = seats.map((seat) => seatView(called, seat, context));
  assert.deepEqual(before[0].players.B.melds, [{ kind: "chi", tiles: [3, 4, 5] }]);
  assert.deepEqual(before[0].players.A.river, [{ rank: 5, claimed: true }]);
  b.melds[0].tiles = [discard5, ...selected.reverse()];
  assert.deepEqual(
    seats.map((seat) => seatView(called, seat, context)),
    before,
  );
  const otherFive = b.concealed.find((id) => Math.floor(id / 4) === 4);
  assert.ok(otherFive !== undefined);
  a.river[0].tile = otherFive;
  b.melds[0].tiles[0] = otherFive;
  b.concealed[b.concealed.indexOf(otherFive)] = discard5;
  assert.deepEqual(seatView(called, "A", context), before[0]);
  assert.deepEqual(before[1].players.B.melds, [{ kind: "chi", tiles: [3, 4, 5] }]);
});

test("T01/T12 加槓の公開牌が手牌かツモ牌かで相手の表示は変わらず、保留中はポン1組だけ", () => {
  const { base, tiles } = deal(C, "1114555888999", "523");
  const [first, second] = base.players;
  first.river.push({ tile: tiles[0], claimed: true }, { tile: tiles[1], claimed: false });
  second.river.push({ tile: second.concealed.pop()!, claimed: false });
  second.drawn = tiles[2];
  const [a, b] = second.concealed.splice(4, 2);
  second.melds.push({ kind: "pon", tiles: [tiles[0], a, b] });
  const tile = second.concealed[4];
  const state = {
    ...base,
    status: "ongoing",
    phase: { kind: "rob_kan", declarer: 1, pon: 0, tile },
  } satisfies RoundState;
  const view = seatView(state, "A", context);
  assert.equal(view.status, "ongoing");
  assert.deepEqual(view.phase, { kind: "robKan", declarer: "B", rank: 5, ponId: "0" });
  assert.deepEqual(view.players.B.melds, [{ kind: "pon", tiles: [5, 5, 5] }]);
  assert.ok(!JSON.stringify(view).includes(tileIds[tile]));
  second.concealed[4] = second.drawn;
  second.drawn = tile;
  assert.deepEqual(seatView(state, "A", context), view);
  assert.throws(() => seatView({ ...state, phase: { ...state.phase, pon: 1 } }, "A", context));
  assert.throws(() =>
    seatView({ ...state, phase: { ...state.phase, tile: tiles[0] } }, "B", context),
  );
});

test("T01 暗槓と大明槓を区別し、鳴かれた牌の履歴照合で暗槓を飛ばす", () => {
  const { base, tiles } = deal("2222333444468", "1111355557777", "6899");
  const [a, b] = base.players;
  a.melds.push({ kind: "closed_kan", tiles: a.concealed.splice(0, 4) });
  a.concealed.push(tiles[0]);
  a.river.push({ tile: tiles[1], claimed: false });
  const [claimed] = b.concealed.splice(4, 1, tiles[2]);
  b.river.push({ tile: claimed, claimed: true });
  a.melds.push({ kind: "open_kan", tiles: [claimed, ...a.concealed.splice(0, 3)] });
  a.drawn = tiles[3];
  const state: RoundState = { ...base, status: "ongoing", phase: discard(0) };
  assert.deepEqual(seatView(state, "B", context).players.A.melds, [
    { kind: "closedKan", tiles: [2, 2, 2, 2] },
    { kind: "openKan", tiles: [3, 3, 3, 3] },
  ]);
  b.river[0].tile = a.melds[0].tiles[0];
  assert.throws(() => seatView(state, "A", context));
});

test("T12 draw_pending は未精算。どちらの席にも相手の手牌を出さない", () => {
  const { base, wall } = deal(B, D, "");
  wall.forEach((tile, i) => base.players[i % 2].river.push({ tile, claimed: false }));
  const state: RoundState = {
    ...base,
    wall_remaining: 0,
    status: "draw_pending",
    phase: { kind: "ended", outcome: { kind: "exhaustive_draw" } },
  };
  for (const seat of seats) {
    const view = seatView(state, seat, context);
    assert.equal(view.status, "draw_pending");
    assert.equal(view.hand.concealed.length, 13);
    assert.equal("hands" in view, false);
    assert.equal("outcome" in view, false);
  }
});

const shape: Scoring["shape"] = {
  kind: "standard",
  pair: 5,
  melds: [
    [1, 1, 1],
    [2, 3, 4],
    [6, 7, 8],
    [9, 9, 9],
  ],
  winning: "pair",
};

test("T02 ツモ精算後は理牌した両手牌、和了牌、許可した役と精算情報を開示", () => {
  const state = t02(A);
  const tile = state.players[0].drawn;
  assert.ok(tile !== null);
  const scoring: Scoring = {
    kind: "yakuman",
    yakuman: ["pure_nine_gates"],
    multiplier: 2,
    payment: 96000,
    deposits: 0,
    shape: structuredClone(shape),
  };
  const outcome = { kind: "win", method: "tsumo", winner: 0, tile, scoring } as const;
  Object.assign(outcome, { secret: true });
  Object.assign(scoring, { waits: [1, 2] });
  Object.assign(scoring.shape, { seed: "secret" });
  const settled: RoundState = {
    ...state,
    points: [196000, 4000],
    status: "win_settled",
    phase: { kind: "ended", outcome },
  };
  for (const seat of seats) {
    const view = seatView(settled, seat, context);
    assert.equal(view.status, "win_settled");
    assert.deepEqual(view.hands, {
      A: Array.from("11123455678999", Number),
      B: Array.from(C, Number),
    });
    assert.equal("hand" in view, false);
    assert.deepEqual(view.outcome, {
      kind: "win",
      method: "tsumo",
      winner: "A",
      rank: 5,
      delta: { A: 96000, B: -96000 },
      scoring: {
        kind: "yakuman",
        yakuman: ["pure_nine_gates"],
        multiplier: 2,
        payment: 96000,
        depositPoints: 0,
        shape,
      },
    });
  }
  settled.players[0].riichi = "double";
  scoring.deposits = 1000;
  const reached = seatView(settled, "B", context);
  assert.equal(reached.status, "win_settled");
  assert.deepEqual(reached.outcome.delta, { A: 96000, B: -96000 });
  scoring.yakuman.push("secret");
  assert.throws(() => seatView(settled, "B", context), invalid);
});

test("T04/T19 宣言牌ロンは河の牌を二重計上せず、供託と支払いを区別し、不採用の搶槓は拒否する", () => {
  const state = response(B, C, true);
  const tile = state.players[0].river[0].tile;
  const scoring: Scoring = {
    kind: "normal",
    yaku: ["chinitsu"],
    han: 6,
    payment: 14000,
    deposits: 1000,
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
  };
  const outcome = { kind: "win", method: "ron", winner: 1, tile, scoring } as const;
  const settled: RoundState = {
    ...state,
    points: [85000, 115000],
    status: "win_settled",
    phase: { kind: "ended", outcome },
  };
  const view = seatView(settled, "A", { ...context, honba: 2 });
  assert.equal(view.status, "win_settled");
  assert.equal(view.players.A.riichi, null);
  assert.equal(view.players.A.points, 85000);
  assert.deepEqual(view.players.A.river, [{ rank: 5, claimed: false }]);
  assert.deepEqual(view.hands.B, Array.from(C, Number));
  assert.deepEqual(view.outcome, {
    kind: "win",
    method: "ron",
    winner: "B",
    rank: 5,
    delta: { A: -14000, B: 15000 },
    scoring: {
      kind: "normal",
      yaku: ["chinitsu"],
      han: 6,
      payment: 14000,
      depositPoints: 1000,
      shape: scoring.shape,
    },
  });
  scoring.yaku.push("chankan");
  assert.throws(() => seatView(settled, "A", { ...context, honba: 2 }), invalid);
});

test("T02 チョンボは罰金を示すがツモ牌を区別しない", () => {
  const state = t02(B);
  const outcome = { kind: "chombo", offender: 0, reason: "invalid_tsumo", payment: 48000 } as const;
  Object.assign(outcome, { candidates: [1], drawn: state.players[0].drawn });
  const settled: RoundState = {
    ...state,
    points: [52000, 148000],
    status: "chombo",
    phase: { kind: "ended", outcome },
  };
  const view = seatView(settled, "B", context);
  assert.equal(view.status, "chombo");
  assert.deepEqual(view.outcome, {
    kind: "chombo",
    offender: "A",
    reason: "invalid_tsumo",
    payment: 48000,
    delta: { A: -48000, B: 48000 },
  });
  const { concealed, drawn } = settled.players[0];
  assert.ok(drawn !== null);
  settled.players[0].drawn = concealed[0];
  concealed[0] = drawn;
  assert.deepEqual(seatView(settled, "B", context), view);
  assert.deepEqual(seatView(settled, "A", context), { ...view, seat: "A" });
  assert.equal(JSON.stringify(view).includes('"id"'), false);
});

const invalid = { name: "TypeError", message: "Invalid seat view input" };

test("T12 再生エラー、不正な公表値・実牌IDは値を含まない例外で拒否", () => {
  const state = t02(A);
  // @ts-expect-error 受信した席名を無検査で渡してはならない。
  assert.throws(() => seatView(state, "secret", context), invalid);
  // @ts-expect-error 再生エラーは局面ではない。
  assert.throws(() => seatView({ status: "error", error: "secret" }, "A", context), invalid);
  for (const patch of [
    { status: "secret" },
    { inventory_valid: false },
    { points: [{ secret: true }, 0] },
    { phase: { kind: "discard", seat: 3 } },
    { phase: { kind: "secret" } },
    { status: "chombo", phase: { kind: "ended", outcome: { kind: "exhaustive_draw" } } },
  ]) {
    assert.throws(
      () => seatView(Object.assign(structuredClone(state), patch), "A", context),
      invalid,
    );
  }
  for (const ids of [
    tileIds.slice(1),
    [...tileIds, tileIds[0]],
    tileIds.with(35, "secret"),
    tileIds.with(35, tileIds[0]),
  ]) {
    assert.throws(() => seatView(state, "A", { ...context, tileIds: ids }), invalid);
  }
  for (const id of [36, -1, 3.5, state.players[1].concealed[0]]) {
    const bad = structuredClone(state);
    bad.players[0].concealed[0] = id;
    for (const seat of seats) assert.throws(() => seatView(bad, seat, context), invalid);
  }
});
