import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeRequest, type RoundState } from "../../engine-wasm/src/bridge.ts";
import { adjudicate, createClock, type Decision, type Seat } from "./deadlines.ts";
import { acceptAction, type AcceptedReceipt, type Action } from "./receipts.ts";
import {
  roundDecision,
  timeoutAction,
  toReplayAction,
  type RoundDecision,
} from "./round-actions.ts";

const tileIds = Array.from({ length: 36 }, (_, index) =>
  (35 - index).toString(16).padStart(32, "0"),
);
const emptyPlayer = { concealed: [], drawn: null, river: [], melds: [], riichi: null };
const receiptBase = { matchId: "match", handId: "hand", version: 3, receiptId: 1 };

type Ongoing = Extract<RoundState, { status: "ongoing" }>;

function fixture(first: string, second: string, wall: string): { state: Ongoing; order: number[] } {
  const counts = Array(9).fill(0) as number[];
  const order = [...first, ...second, ...wall].map((digit) => {
    const rank = Number(digit) - 1;
    assert.ok(rank >= 0 && rank < 9 && counts[rank] < 4);
    return rank * 4 + counts[rank]++;
  });
  for (let rank = 0; rank < 9; rank++) {
    while (counts[rank] < 4) order.push(rank * 4 + counts[rank]++);
  }
  assert.equal(first.length, 13);
  assert.equal(second.length, 13);
  assert.equal(order.length, 36);
  return {
    order,
    state: {
      status: "ongoing",
      points: [100_000, 100_000],
      deposits: 0,
      wall_remaining: 9,
      inventory_valid: true,
      players: [
        { ...emptyPlayer, concealed: order.slice(0, 13), drawn: order[26] },
        { ...emptyPlayer, concealed: order.slice(13, 26) },
      ],
      phase: { kind: "discard", seat: 0, forbidden: Array(9).fill(false) },
    },
  };
}

function requireDecision(state: RoundState): RoundDecision {
  const decision = roundDecision(state, tileIds);
  assert.ok(decision);
  return decision;
}

function types(decision: RoundDecision): string[] {
  return decision.allowedActions.map((action) => action.type).sort();
}

function discardIds(decision: RoundDecision): readonly string[] {
  const discard = decision.allowedActions.find((action) => action.type === "discard");
  assert.equal(discard?.type, "discard");
  return discard.tileIds;
}

function accept(
  decision: RoundDecision,
  action: Action,
  selected: readonly string[] = [],
  seat = decision.seat,
) {
  const initial = createClock("match", { A: 1, B: 1 });
  const offer = adjudicate(initial, 0, {
    type: "offer",
    ...receiptBase,
    phase: decision.phase,
    seat: decision.seat,
  });
  assert.equal(offer.kind, "accepted");
  return acceptAction(
    {
      clock: offer.clock,
      version: receiptBase.version,
      at: 1,
      connection: { seat, generation: 1 },
      allowedActions: decision.allowedActions,
      ownedTileIds: decision.ownedTileIds,
      accepted: [],
    },
    { ...receiptBase, operationId: "operation", action, tileIds: selected },
  );
}

function accepted(
  decision: RoundDecision,
  action: Action,
  selected: readonly string[] = [],
): AcceptedReceipt {
  const result = accept(decision, action, selected);
  assert.equal(result.kind, "accepted");
  return result.receipt;
}

function expired(decision: RoundDecision, overrides: Partial<Decision> = {}): Decision {
  return {
    handId: "hand",
    receiptId: 1,
    version: 3,
    phase: decision.phase,
    pending: [decision.seat],
    openedAt: 0,
    deadline: 60_000,
    ...overrides,
  };
}

function stateAfterCall(): Ongoing {
  const { state, order } = fixture("1112345678999", "1223344667778", "5");
  const player = state.players[1];
  const chosen = [3, 4].map((rank) => {
    const tile = player.concealed.find((id) => Math.floor(id / 4) + 1 === rank);
    assert.ok(tile !== undefined);
    return tile;
  });
  return {
    ...state,
    players: [
      { ...state.players[0], drawn: null, river: [{ tile: order[26], claimed: true }] },
      {
        ...player,
        concealed: player.concealed.filter((id) => !chosen.includes(id)),
        melds: [{ kind: "chi", tiles: [order[26], ...chosen] }],
      },
    ],
    phase: {
      kind: "discard",
      seat: 1,
      forbidden: [false, true, false, false, true, false, false, false, false],
    },
  };
}

test("摸牌後の公開条件から席・受付権限・本人の実牌IDを構築する", () => {
  const { state } = fixture("1112345678999", "1223344667778", "6");
  const original = structuredClone(state);
  const decision = requireDecision(state);
  const expected = [...state.players[0].concealed, state.players[0].drawn!].map(
    (id) => tileIds[id],
  );
  assert.equal(decision.phase, "discard");
  assert.equal(decision.seat, "A");
  assert.deepEqual(types(decision), ["closedKan", "discard", "reach", "tsumo"]);
  assert.deepEqual(discardIds(decision), expected);
  assert.deepEqual(decision.ownedTileIds, expected);
  assert.deepEqual(state, original);
});

test("T01 牌の保存則違反や不正な内部牌ID・打牌制限では判断を提示しない", () => {
  const { state } = fixture("1112345678999", "1223344667778", "6");
  assert.throws(() => roundDecision({ ...state, inventory_valid: false }, tileIds));
  for (const drawn of [-1, 36, 1.5]) {
    assert.throws(() =>
      roundDecision(
        { ...state, players: [{ ...state.players[0], drawn }, state.players[1]] },
        tileIds,
      ),
    );
  }
  assert.throws(() =>
    roundDecision(
      { ...state, phase: { kind: "discard", seat: 0, forbidden: Array(9) as boolean[] } },
      tileIds,
    ),
  );
});

test("T02 同じ公開局面の和了形と未完成形をツモ確定まで区別しない", () => {
  const decisions = [
    fixture("1112345678999", "1223344667778", "6852345589"),
    fixture("1122344567899", "1223344667778", "6851355899"),
  ].map(({ state, order }) =>
    requireDecision({
      ...state,
      wall_remaining: 7,
      players: [
        { ...state.players[0], drawn: order[28], river: [{ tile: order[26], claimed: false }] },
        { ...state.players[1], river: [{ tile: order[27], claimed: false }] },
      ],
    }),
  );
  assert.deepEqual(types(decisions[0]), types(decisions[1]));
  for (const decision of decisions) {
    assert.deepEqual(toReplayAction(accepted(decision, { type: "tsumo" }), tileIds), {
      seat: 0,
      kind: "tsumo",
    });
    const discard = discardIds(decision)[0];
    assert.deepEqual(toReplayAction(accepted(decision, { type: "reach" }, [discard]), tileIds), {
      seat: 0,
      kind: "riichi",
      tile: tileIds.indexOf(discard),
    });
  }
});

test("T03 正しいロンと誤ロンを受理前に区別せず、見送りも変換する", () => {
  const decisions = ["1112345678999", "1122344567899"].map((child) => {
    const { state, order } = fixture("1223344667778", child, "5");
    return requireDecision({
      ...state,
      players: [
        { ...state.players[0], drawn: null, river: [{ tile: order[26], claimed: false }] },
        state.players[1],
      ],
      phase: { kind: "response", discarder: 0, tile: order[26], riichi_pending: false },
    });
  });
  assert.deepEqual(types(decisions[0]), types(decisions[1]));
  for (const decision of decisions) {
    assert.equal(decision.phase, "response");
    assert.equal(decision.seat, "B");
    assert.deepEqual(types(decision), ["chi", "draw", "openKan", "pon", "ron"]);
    assert.deepEqual(toReplayAction(accepted(decision, { type: "ron" }), tileIds), {
      seat: 1,
      kind: "ron",
    });
    assert.deepEqual(toReplayAction(accepted(decision, { type: "draw" }), tileIds), {
      seat: 1,
      kind: "pass",
    });
  }
});

test("T04 宣言者・応答者の正誤にかかわらず同じリーチ・ロン・見送り・誤チーを受理", () => {
  for (const first of ["1112345678999", "1122344567899"]) {
    for (const second of ["1223344667778", "1223334455668"]) {
      const { state, order } = fixture(first, second, "5");
      const reach = accepted(requireDecision(state), { type: "reach" }, [tileIds[order[26]]]);
      assert.deepEqual(toReplayAction(reach, tileIds), {
        seat: 0,
        kind: "riichi",
        tile: order[26],
      });
      const response = requireDecision({
        ...state,
        players: [
          { ...state.players[0], drawn: null, river: [{ tile: order[26], claimed: false }] },
          state.players[1],
        ],
        phase: { kind: "response", discarder: 0, tile: order[26], riichi_pending: true },
      });
      assert.deepEqual(types(response), ["chi", "draw", "openKan", "pon", "ron"]);
      assert.deepEqual(toReplayAction(accepted(response, { type: "ron" }), tileIds), {
        seat: 1,
        kind: "ron",
      });
      assert.deepEqual(toReplayAction(accepted(response, { type: "draw" }), tileIds), {
        seat: 1,
        kind: "pass",
      });
      const badChi = [3, 6].map((rank) => {
        const tile = state.players[1].concealed.find((id) => Math.floor(id / 4) + 1 === rank);
        assert.ok(tile !== undefined);
        return tileIds[tile];
      });
      const call = accepted(response, { type: "chi" }, badChi);
      assert.deepEqual(toReplayAction(call, tileIds), {
        seat: 1,
        kind: "chi",
        tiles: call.tileIds.map((id) => tileIds.indexOf(id)),
      });
    }
  }
});

test("正しいチーと誤チー・誤ポンはいずれも選択の正否を検査せず受理", () => {
  const { state, order } = fixture("1112345678999", "1223344667778", "5");
  const response = requireDecision({
    ...state,
    players: [{ ...state.players[0], drawn: null }, state.players[1]],
    phase: { kind: "response", discarder: 0, tile: order[26], riichi_pending: false },
  });
  const rank = (n: number) =>
    state.players[1].concealed.filter((id) => Math.floor(id / 4) + 1 === n);
  for (const [type, ids] of [
    ["chi", [rank(3)[0], rank(4)[0]]],
    ["chi", [rank(3)[0], rank(6)[0]]],
    ["pon", rank(2).slice(0, 2)],
  ] as const) {
    const receipt = accepted(
      response,
      { type },
      ids.map((id) => tileIds[id]),
    );
    assert.deepEqual(toReplayAction(receipt, tileIds), {
      seat: 1,
      kind: type,
      tiles: receipt.tileIds.map((id) => tileIds.indexOf(id)),
    });
  }
});

test("席Bの摸牌と席Bの打牌への応答を正しい席と実牌に対応付ける", () => {
  const { state, order } = fixture("1112345678999", "1223344667778", "5");
  const bDraw: Ongoing = {
    ...state,
    players: [
      { ...state.players[0], drawn: null },
      { ...state.players[1], drawn: order[26] },
    ],
    phase: { kind: "discard", seat: 1, forbidden: Array(9).fill(false) },
  };
  const draw = requireDecision(bDraw);
  assert.equal(draw.seat, "B");
  assert.deepEqual(
    toReplayAction(accepted(draw, { type: "discard" }, [tileIds[order[26]]]), tileIds),
    {
      seat: 1,
      kind: "discard",
      tile: order[26],
    },
  );
  const response = requireDecision({
    ...bDraw,
    players: [bDraw.players[0], { ...bDraw.players[1], drawn: null }],
    phase: { kind: "response", discarder: 1, tile: order[26], riichi_pending: false },
  });
  assert.equal(response.seat, "A");
  assert.deepEqual(toReplayAction(accepted(response, { type: "ron" }), tileIds), {
    seat: 0,
    kind: "ron",
  });
});

test("リーチ、最終打牌、副露、持ち点、リーチ後の制限は公開情報から適用", () => {
  const { state, order } = fixture("1112345678999", "1223344667778", "5");
  const draw = state.players[0].drawn!;
  const riichi: Ongoing = {
    ...state,
    players: [{ ...state.players[0], riichi: "single" }, state.players[1]],
  };
  const decision = requireDecision(riichi);
  assert.deepEqual(types(decision), ["closedKan", "discard", "tsumo"]);
  assert.deepEqual(discardIds(decision), [tileIds[draw]]);
  assert.equal(accept(decision, { type: "discard" }, [tileIds[order[0]]]).kind, "rejected");
  assert.deepEqual(
    toReplayAction(accepted(decision, { type: "discard" }, [tileIds[draw]]), tileIds),
    {
      seat: 0,
      kind: "discard",
      tile: draw,
    },
  );

  assert.deepEqual(types(requireDecision({ ...state, points: [999, 199_001] })), [
    "closedKan",
    "discard",
    "tsumo",
  ]);
  assert.deepEqual(types(requireDecision({ ...state, wall_remaining: 0 })), ["discard", "tsumo"]);
  const pon = requireDecision({
    ...state,
    players: [
      { ...state.players[0], melds: [{ kind: "pon", tiles: [1, 2, 3] }] },
      state.players[1],
    ],
  });
  assert.deepEqual(types(pon), ["addedKan", "closedKan", "discard", "tsumo"]);
  assert.ok(types(requireDecision({ ...state, points: [1_000, 199_000] })).includes("reach"));
  assert.deepEqual(
    toReplayAction(accepted(requireDecision(state), { type: "reach" }, [tileIds[draw]]), tileIds),
    {
      seat: 0,
      kind: "riichi",
      tile: draw,
    },
  );

  const response: Ongoing = {
    ...state,
    players: [state.players[0], { ...state.players[1], riichi: "double" }],
    phase: { kind: "response", discarder: 0, tile: draw, riichi_pending: false },
  };
  assert.deepEqual(types(requireDecision(response)), ["draw", "ron"]);
  const last = requireDecision({ ...response, wall_remaining: 0 });
  assert.equal(last.phase, "lastDiscard");
  assert.deepEqual(types(last), ["pass", "ron"]);
  assert.deepEqual(toReplayAction(accepted(last, { type: "pass" }), tileIds), {
    seat: 1,
    kind: "pass",
  });
  assert.equal(accept(last, { type: "draw" }).kind, "rejected");
  assert.equal(
    accept(last, { type: "chi" }, [tileIds[order[13]], tileIds[order[14]]]).kind,
    "rejected",
  );
});

test("T18 食い替えに当たる牌は受付外、他の手牌は受付可能", () => {
  const state = stateAfterCall();
  const decision = requireDecision(state);
  assert.equal(decision.phase, "afterCall");
  assert.deepEqual(types(decision), ["discard"]);
  for (const tile of state.players[1].concealed) {
    const forbidden = Math.floor(tile / 4) === 1 || Math.floor(tile / 4) === 4;
    assert.equal(discardIds(decision).includes(tileIds[tile]), !forbidden);
    assert.equal(
      accept(decision, { type: "discard" }, [tileIds[tile]]).kind,
      forbidden ? "rejected" : "accepted",
    );
  }
});

test("T05/T12 槓も不正な席・他人の牌・重複牌・未公開のポンを裁定に渡さない", () => {
  const { state, order } = fixture("1112345678999", "1223344667778", "5");
  const response: Ongoing = {
    ...state,
    phase: { kind: "response", discarder: 0, tile: order[26], riichi_pending: false },
  };
  const decision = requireDecision(response);
  const own = tileIds[order[13]];
  assert.equal(accept(decision, { type: "ron" }, [], "A").kind, "rejected");
  assert.equal(accept(decision, { type: "chi" }, [own, tileIds[order[0]]]).kind, "rejected");
  assert.equal(accept(decision, { type: "chi" }, [own, own]).kind, "rejected");
  assert.equal(
    accept(decision, { type: "openKan" }, [own, tileIds[order[14]], tileIds[order[0]]]).kind,
    "rejected",
  );
  const discard = requireDecision(state);
  assert.equal(
    accept(discard, { type: "closedKan" }, [
      tileIds[order[0]],
      tileIds[order[1]],
      tileIds[order[2]],
      tileIds[order[0]],
    ]).kind,
    "rejected",
  );
  assert.equal(
    accept(discard, { type: "addedKan", ponId: "pon" }, [tileIds[order[0]]]).kind,
    "rejected",
  );
});

test("T05/T19 公開ポンの位置、山と成立槓の総数だけで受付を決め、正誤判定は保留する", () => {
  const { state, order } = fixture("1112345678999", "1223344667778", "5");
  const [first, second] = state.players;
  first.melds = [{ kind: "closed_kan", tiles: [0, 1, 2, 3] }];
  second.melds = [];
  assert.deepEqual(types(requireDecision(state)), ["closedKan", "discard", "reach", "tsumo"]);
  first.melds.push({ kind: "pon", tiles: [8, 9, 10] });
  const decision = requireDecision(state);
  assert.deepEqual(types(decision), ["addedKan", "closedKan", "discard", "tsumo"]);
  const selected = [tileIds[order[26]]];
  for (const ponId of ["0", "01", "2", "-1"])
    assert.equal(accept(decision, { type: "addedKan", ponId }, selected).kind, "rejected");
  const receipt = accepted(decision, { type: "addedKan", ponId: "1" }, selected);
  assert.deepEqual(toReplayAction(receipt, tileIds), {
    seat: 0,
    kind: "added_kan",
    tile: order[26],
    pon: 1,
  });
  const response: Ongoing = {
    ...state,
    phase: { kind: "rob_kan", declarer: 0, tile: order[26], pon: 1 },
  };
  const rob = requireDecision(response);
  assert.equal(rob.seat, "B");
  assert.equal(rob.phase, "robKan");
  assert.deepEqual(types(rob), ["pass", "ron"]);
  assert.deepEqual(
    timeoutAction(response, tileIds, expired(rob), () => assert.fail()),
    { seat: 1, kind: "pass" },
  );
  second.melds.push(
    { kind: "open_kan", tiles: [12, 13, 14, 15] },
    { kind: "added_kan", tiles: [16, 17, 18, 19] },
    { kind: "closed_kan", tiles: [20, 21, 22, 23] },
  );
  assert.deepEqual(types(requireDecision(state)), ["discard", "tsumo"]);
  const fifth = requireDecision({
    ...state,
    phase: { kind: "response", discarder: 0, tile: order[26], riichi_pending: false },
  });
  assert.deepEqual(types(fifth), ["chi", "draw", "pon", "ron"]);
});

test("公開4面子では加槓以外の新たな鳴きを受け付けない", () => {
  const { state } = fixture("1112345678999", "1223344667778", "5");
  state.players[0].melds = [
    { kind: "chi", tiles: [0, 4, 8] },
    { kind: "pon", tiles: [12, 13, 14] },
    { kind: "pon", tiles: [20, 21, 22] },
    { kind: "pon", tiles: [28, 29, 30] },
  ];
  const decision = requireDecision(state);
  assert.deepEqual(types(decision), ["addedKan", "addedKan", "addedKan", "discard", "tsumo"]);
  assert.deepEqual(
    decision.allowedActions.filter((action) => action.type === "addedKan"),
    ["1", "2", "3"].map((ponId) => ({ type: "addedKan", ponId })),
  );
  const response = requireDecision({
    ...state,
    phase: { kind: "response", discarder: 1, tile: 15, riichi_pending: false },
  });
  assert.deepEqual(types(response), ["draw", "ron"]);
});

test("変換不能な受理済み操作・ID対応表では例外で処理を中止する", () => {
  const decision = requireDecision(fixture("1112345678999", "1223344667778", "5").state);
  const receipt = accepted(decision, { type: "discard" }, [decision.ownedTileIds[0]]);
  for (const invalid of [
    { ...receipt, tileIds: [] },
    { ...receipt, tileIds: Array(1) as string[] },
    { ...receipt, tileIds: ["unknown"] },
    {
      ...receipt,
      action: { type: "chi" as const },
      tileIds: [receipt.tileIds[0], receipt.tileIds[0]],
    },
    { ...receipt, action: { type: "closedKan" as const } },
    { ...receipt, seat: "C" as Seat },
  ])
    assert.throws(() => toReplayAction(invalid, tileIds));
  const sparse = [...tileIds];
  delete sparse[35];
  for (const mapping of [
    tileIds.slice(1),
    sparse,
    [...tileIds.slice(0, 35), tileIds[0]],
    tileIds.with(35, tileIds[5].toUpperCase()),
    [...tileIds.slice(0, 35), "x".repeat(32)],
  ]) {
    assert.throws(() =>
      roundDecision(fixture("1112345678999", "1223344667778", "5").state, mapping),
    );
    assert.throws(() => toReplayAction(receipt, mapping));
  }
});

test("受付と変換結果はWasmの要求エンコーダにそのまま渡せる", () => {
  const { state, order } = fixture("1112345678999", "1223344667778", "5");
  const decision = requireDecision(state);
  const converted = toReplayAction(
    accepted(decision, { type: "reach" }, [tileIds[order[26]]]),
    tileIds,
  );
  const bytes = encodeRequest({
    order,
    dealer: 0,
    points: [100_000, 100_000],
    deposits: 0,
    honba: 0,
    actions: [converted],
  });
  assert.deepEqual(Array.from(bytes.slice(50)), [1, 0, 1, order[26], 255]);
});

test("時計から失効した判断を自動操作に変換する", () => {
  const state = stateAfterCall();
  const decision = requireDecision(state);
  const initial = createClock("match", { A: 1, B: 1 });
  const offer = adjudicate(initial, 0, {
    type: "offer",
    ...receiptBase,
    phase: decision.phase,
    seat: decision.seat,
  });
  assert.equal(offer.kind, "accepted");
  const due = adjudicate(offer.clock, 60_000, { type: "alarm" });
  assert.equal(due.kind, "timeout");
  const result = timeoutAction(state, tileIds, due.expired, (candidates) => candidates[0]);
  assert.deepEqual(result, {
    seat: 1,
    kind: "discard",
    tile: tileIds.indexOf(discardIds(decision)[0]),
  });
  assert.equal(due.clock.decision, null);
});

test("時間切れは見送り・ツモ切り、鳴き後だけ候補から外部選択する", () => {
  const { state, order } = fixture("1112345678999", "1223344667778", "5");
  const draw = requireDecision(state);
  const neverChoose = () => {
    throw new Error("unexpected selection");
  };
  assert.deepEqual(timeoutAction(state, tileIds, expired(draw), neverChoose), {
    seat: 0,
    kind: "discard",
    tile: order[26],
  });
  for (const wall_remaining of [9, 0]) {
    const response: Ongoing = {
      ...state,
      wall_remaining,
      phase: { kind: "response", discarder: 0, tile: order[26], riichi_pending: false },
    };
    const decision = requireDecision(response);
    assert.deepEqual(timeoutAction(response, tileIds, expired(decision), neverChoose), {
      seat: 1,
      kind: "pass",
    });
  }
  const called = stateAfterCall();
  const decision = requireDecision(called);
  const candidates = discardIds(decision);
  for (const [index, expected] of candidates.entries()) {
    assert.deepEqual(
      timeoutAction(called, tileIds, expired(decision), (offered) => {
        assert.deepEqual(offered, candidates);
        return offered[index];
      }),
      { seat: 1, kind: "discard", tile: tileIds.indexOf(expected) },
    );
  }
  assert.throws(() => timeoutAction(called, tileIds, expired(decision), () => tileIds[0]));
  assert.throws(() =>
    timeoutAction(called, tileIds, expired(decision), (offered) => {
      (offered as string[]).push(tileIds[0]);
      return tileIds[0];
    }),
  );
  assert.throws(() =>
    timeoutAction(called, tileIds, expired(decision, { pending: ["A"] }), () => candidates[0]),
  );
  assert.throws(() =>
    timeoutAction(called, tileIds, expired(decision, { phase: "discard" }), () => candidates[0]),
  );
  assert.throws(() =>
    timeoutAction(called, tileIds, expired(decision, { pending: ["A", "B"] }), () => candidates[0]),
  );
  const ended: RoundState = {
    ...state,
    status: "draw_pending",
    phase: { kind: "ended", outcome: { kind: "exhaustive_draw" } },
  };
  assert.equal(roundDecision(ended, tileIds), null);
  assert.throws(() => timeoutAction(ended, tileIds, expired(draw), neverChoose));
});
