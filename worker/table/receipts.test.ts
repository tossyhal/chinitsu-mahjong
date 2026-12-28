import assert from "node:assert/strict";
import { test } from "node:test";
import { adjudicate, createClock, markSettled, type Clock, type ClockEvent } from "./deadlines.ts";
import { acceptAction, type Action, type AllowedAction, type ReceiptContext } from "./receipts.ts";

type Phase = NonNullable<Clock["decision"]>["phase"];
const match = "match";
const hand = "hand";
const receipt = { matchId: match, handId: hand, receiptId: 1, version: 7 };
const connection = { seat: "A", generation: 1 } as const;

function open(phase: Phase, clock = createClock(match, { A: 1, B: 1 }), at = 0): Clock {
  const offer: ClockEvent =
    phase === "declaration"
      ? { type: "offer", ...receipt, phase, pending: ["A", "B"] }
      : phase === "interval"
        ? { type: "offer", ...receipt, phase }
        : { type: "offer", ...receipt, phase, seat: "A" };
  const result = adjudicate(clock, at, offer);
  assert.equal(result.kind, "accepted");
  return result.clock;
}

function request(action: Action = { type: "ron" }, tileIds: string[] = []) {
  return { ...receipt, operationId: "operation", action, tileIds };
}

function context(clock: Clock, overrides: Partial<ReceiptContext> = {}): ReceiptContext {
  return {
    clock,
    version: receipt.version,
    at: 1_000,
    connection,
    allowedActions: [{ type: "ron" }],
    ownedTileIds: ["a", "b", "c", "d"],
    accepted: [],
    ...overrides,
  };
}

function accepted(result: ReturnType<typeof acceptAction>) {
  assert.equal(result.kind, "accepted");
  return result;
}

test("公開上可能な確定を一度だけ、入力を変更せず裁定候補にする", () => {
  const clock = open("response");
  const state = context(clock);
  const input = request();
  const original = structuredClone({ state, input });
  const result = accepted(acceptAction(state, input));
  assert.equal(result.clock.decision, null);
  assert.deepEqual(result.receipt, { ...input, seat: "A" });
  assert.deepEqual({ state, input }, original);
});

test("T17/T20 降参は手番によらず現世代・現局面でのみ有効、期限到来を優先する", () => {
  const clock = open("discard");
  const input = { type: "surrender", matchId: match, handId: hand, version: receipt.version };
  const sender = { seat: "B", generation: 1 } as const;
  const state = context(clock, { connection: sender });
  assert.deepEqual(acceptAction(state, input).clock.result, {
    kind: "surrender",
    loser: "B",
    at: 1000,
  });
  assert.equal(acceptAction({ ...state, at: 60000 }, input).kind, "timeout");
  assert.equal(
    acceptAction({ ...state, connection: { ...sender, generation: 0 } }, input).kind,
    "rejected",
  );
  assert.equal(acceptAction({ ...state, version: input.version + 1 }, input).kind, "rejected");
  assert.equal(acceptAction(state, { ...input, seat: "A" }).kind, "rejected");
});

test("T12 JSONの余分な席・世代・点数、壊れた形式と不正な識別子は一律に拒否", () => {
  const clock = open("response");
  const state = context(clock);
  const base = request();
  const invalid: unknown[] = [
    null,
    [],
    "ron",
    { ...base, seat: "B" },
    { ...base, generation: 2 },
    { ...base, points: 1_000_000 },
    { ...base, action: { type: "ron", seat: "A" } },
    { ...base, action: { type: "constructor" } },
    { ...base, action: { type: "chi", tiles: ["a", "b"] } },
    { ...base, action: null },
    { ...base, action: ["ron"] },
    { ...base, tileIds: "a" },
    { ...base, operationId: "" },
    { ...base, operationId: "x".repeat(257) },
    { ...base, version: -1 },
    { ...base, version: 7.5 },
    { ...base, version: Number.MAX_SAFE_INTEGER + 1 },
    { ...base, receiptId: 0 },
    { ...base, matchId: "another-match" },
    { ...base, handId: "old-hand" },
    { ...base, version: 6 },
    { ...base, receiptId: 2 },
  ];
  for (const input of invalid) {
    assert.deepEqual(acceptAction(state, input), { kind: "rejected", clock });
  }
  assert.equal(adjudicate(clock, 60_000, { type: "alarm" }).kind, "timeout");
});

test("T12 枚数、所有、重複と公開上の操作権だけを検査し牌種や正誤を見ない", () => {
  const clock = open("response");
  const state = context(clock, { allowedActions: [{ type: "chi" }] });
  for (const tiles of [[], ["a"], ["a", "a"], ["a", "foreign"], ["a", "b", "c"], ["", "a"]]) {
    assert.deepEqual(acceptAction(state, request({ type: "chi" }, tiles)), {
      kind: "rejected",
      clock,
    });
  }
  assert.equal(acceptAction(state, request({ type: "pon" }, ["a", "b"])).kind, "rejected");
  for (const tiles of [
    ["a", "b"],
    ["a", "c"],
    ["c", "d"],
  ]) {
    const result = accepted(acceptAction(state, request({ type: "chi" }, tiles)));
    assert.deepEqual(result.receipt.tileIds, tiles);
  }
});

test("操作ごとの枚数と局面を固定し、卓の公開許可と交差するものだけ受理", () => {
  const cases: Array<[Phase, Action, AllowedAction, string[]]> = [
    ["response", { type: "draw" }, { type: "draw" }, []],
    ["response", { type: "ron" }, { type: "ron" }, []],
    ["response", { type: "chi" }, { type: "chi" }, ["a", "b"]],
    ["response", { type: "pon" }, { type: "pon" }, ["a", "b"]],
    ["response", { type: "openKan" }, { type: "openKan" }, ["a", "b", "c"]],
    ["discard", { type: "discard" }, { type: "discard", tileIds: ["a"] }, ["a"]],
    ["discard", { type: "reach" }, { type: "reach" }, ["a"]],
    ["discard", { type: "tsumo" }, { type: "tsumo" }, []],
    ["discard", { type: "closedKan" }, { type: "closedKan" }, ["a", "b", "c", "d"]],
    [
      "discard",
      { type: "addedKan", ponId: "public-pon" },
      { type: "addedKan", ponId: "public-pon" },
      ["a"],
    ],
    ["afterCall", { type: "discard" }, { type: "discard", tileIds: ["a"] }, ["a"]],
    ["robKan", { type: "ron" }, { type: "ron" }, []],
    ["robKan", { type: "pass" }, { type: "pass" }, []],
    ["lastDiscard", { type: "ron" }, { type: "ron" }, []],
    ["lastDiscard", { type: "pass" }, { type: "pass" }, []],
    ["declaration", { type: "tenpai" }, { type: "tenpai" }, []],
    ["declaration", { type: "noten" }, { type: "noten" }, []],
    ["interval", { type: "nextHand" }, { type: "nextHand" }, []],
    ["interval", { type: "offerDraw" }, { type: "offerDraw" }, []],
    ["interval", { type: "acceptDraw" }, { type: "acceptDraw" }, []],
  ];
  for (const [phase, action, permission, tiles] of cases) {
    const clock = open(phase);
    const state = context(clock, { allowedActions: [permission] });
    assert.equal(
      acceptAction(state, request(action, tiles)).kind,
      "accepted",
      `${phase}/${action.type}`,
    );
    assert.equal(
      acceptAction(state, request(action, [...tiles, "extra"])).kind,
      "rejected",
      `${phase}/${action.type} count`,
    );
    assert.equal(
      acceptAction({ ...state, allowedActions: [] }, request(action, tiles)).kind,
      "rejected",
      `${phase}/${action.type} permission`,
    );
    const other = open(phase === "declaration" ? "response" : "declaration");
    assert.equal(
      acceptAction({ ...state, clock: other }, request(action, tiles)).kind,
      "rejected",
      `${phase}/${action.type} phase`,
    );
  }
});

test("打牌の公開制限と加槓の公開ポンIDを検査し、それ以外の牌は推測しない", () => {
  const clock = open("discard");
  const state = context(clock, {
    allowedActions: [
      { type: "discard", tileIds: ["a", "foreign"] },
      { type: "addedKan", ponId: "public-pon" },
    ],
  });
  assert.equal(acceptAction(state, request({ type: "discard" }, ["a"])).kind, "accepted");
  for (const tile of ["b", "foreign"]) {
    assert.equal(acceptAction(state, request({ type: "discard" }, [tile])).kind, "rejected");
  }
  assert.equal(
    acceptAction(state, request({ type: "addedKan", ponId: "public-pon" }, ["b"])).kind,
    "accepted",
  );
  assert.equal(
    acceptAction(state, request({ type: "addedKan", ponId: "another-pon" }, ["b"])).kind,
    "rejected",
  );
  assert.equal(
    acceptAction(state, { ...request(), action: { type: "addedKan" }, tileIds: ["a"] }).kind,
    "rejected",
  );
});

test("T17 旧世代、切断中、対象外の席は再送も新規確定もできない", () => {
  const clock = open("response");
  const first = accepted(acceptAction(context(clock), request()));
  const replaced = adjudicate(first.clock, 2_000, {
    type: "reconnect",
    matchId: match,
    seat: "A",
    generation: 1,
  }).clock;
  const retry = context(replaced, { accepted: [first.receipt] });
  assert.equal(acceptAction(retry, request()).kind, "rejected");
  assert.equal(
    acceptAction({ ...retry, connection: { seat: "A", generation: 2 } }, request()).kind,
    "duplicate",
  );

  const before = adjudicate(clock, 2_000, {
    type: "reconnect",
    matchId: match,
    seat: "A",
    generation: 1,
  }).clock;
  assert.equal(acceptAction(context(before, { at: 3_000 }), request()).kind, "rejected");
  assert.equal(
    acceptAction(
      context(before, { at: 3_000, connection: { seat: "A", generation: 2 } }),
      request(),
    ).kind,
    "accepted",
  );
  assert.equal(
    acceptAction(context(clock, { connection: { seat: "B", generation: 1 } }), request()).kind,
    "rejected",
  );
  const disconnected = adjudicate(clock, 2_000, {
    type: "disconnect",
    matchId: match,
    seat: "A",
    generation: 1,
  }).clock;
  assert.equal(acceptAction(context(disconnected, { at: 3_000 }), request()).kind, "rejected");
});

test("T12/T17 同一操作IDの再送は牌の順番を正規化し再裁定せず、異内容や別受付への付け替えは拒否", () => {
  const clock = open("response");
  const initial = context(clock, { allowedActions: [{ type: "chi" }] });
  const first = accepted(acceptAction(initial, request({ type: "chi" }, ["b", "a"])));
  assert.deepEqual(first.receipt.tileIds, ["a", "b"]);
  const retry = context(first.clock, {
    accepted: [first.receipt],
    allowedActions: [],
    ownedTileIds: [],
  });
  assert.deepEqual(acceptAction(retry, request({ type: "chi" }, ["a", "b"])), {
    kind: "duplicate",
    clock: first.clock,
  });
  assert.equal(acceptAction(retry, request({ type: "chi" }, ["a", "c"])).kind, "rejected");
  assert.equal(acceptAction(retry, request({ type: "pon" }, ["a", "b"])).kind, "rejected");
  assert.equal(
    acceptAction(retry, { ...request({ type: "chi" }, ["a", "b"]), operationId: "other" }).kind,
    "rejected",
  );

  const next = adjudicate(first.clock, 2_000, {
    type: "offer",
    matchId: match,
    handId: "new-hand",
    receiptId: 2,
    version: 8,
    phase: "response",
    seat: "A",
  }).clock;
  const nextState = context(next, {
    at: 3_000,
    accepted: [first.receipt],
    allowedActions: [{ type: "chi" }],
  });
  assert.equal(acceptAction(nextState, request({ type: "chi" }, ["a", "b"])).kind, "duplicate");
  assert.equal(
    acceptAction(nextState, {
      ...request({ type: "chi" }, ["a", "b"]),
      handId: "new-hand",
      receiptId: 2,
      version: 8,
    }).kind,
    "rejected",
  );
  assert.equal(
    acceptAction(nextState, { ...request({ type: "chi" }, ["a", "b"]), operationId: "new" }).kind,
    "rejected",
  );
  const rematch = adjudicate(createClock("another-match", { A: 1, B: 1 }), 0, {
    type: "offer",
    ...receipt,
    matchId: "another-match",
    phase: "response",
    seat: "A",
  }).clock;
  const rematchState = context(rematch, {
    accepted: [first.receipt],
    allowedActions: [{ type: "chi" }],
  });
  assert.equal(acceptAction(rematchState, request({ type: "chi" }, ["a", "b"])).kind, "rejected");
  const rebound = { ...request({ type: "chi" }, ["a", "b"]), matchId: "another-match" };
  assert.equal(acceptAction(rematchState, rebound).kind, "rejected");
  assert.equal(acceptAction(rematchState, { ...rebound, operationId: "new" }).kind, "accepted");
});

test("流局申告は共通の受付・版・期限のまま両席が各1回確定し、候補は自席の内容だけ", () => {
  const clock = open("declaration");
  for (const [firstSeat, secondSeat] of [
    ["A", "B"],
    ["B", "A"],
  ] as const) {
    const firstContext = context(clock, {
      connection: { seat: firstSeat, generation: 1 },
      allowedActions: [{ type: "tenpai" }],
    });
    const first = accepted(acceptAction(firstContext, request({ type: "tenpai" })));
    assert.deepEqual(first.clock.decision, { ...clock.decision, pending: [secondSeat] });
    const secondContext = context(first.clock, {
      at: 9_999,
      connection: { seat: secondSeat, generation: 1 },
      allowedActions: [{ type: "noten" }],
      accepted: [first.receipt],
    });
    const second = accepted(acceptAction(secondContext, request({ type: "noten" })));
    assert.equal(second.clock.decision, null);
    assert.deepEqual(second.receipt, { ...request({ type: "noten" }), seat: secondSeat });
    assert.equal(
      acceptAction(
        { ...firstContext, clock: first.clock, accepted: [first.receipt] },
        request({ type: "tenpai" }),
      ).kind,
      "duplicate",
    );
    assert.equal(
      acceptAction(
        { ...firstContext, clock: first.clock, accepted: [first.receipt] },
        { ...request({ type: "tenpai" }), operationId: "other" },
      ).kind,
      "rejected",
    );
  }
});

test("T16 期限直前の受付は保存が遅れても有効、期限ちょうど以降は入力より時間切れ先行", () => {
  const initial = createClock(match, { A: 1, B: 1 });
  const clock = open("response", { ...initial, handId: hand, reserveMs: { A: 0, B: 40_000 } });
  const early = accepted(acceptAction(context(clock, { at: 19_999 }), request()));
  assert.equal(early.clock.decision, null);
  assert.deepEqual(adjudicate(early.clock, 21_000, { type: "alarm" }), {
    kind: "ignored",
    clock: early.clock,
  });
  const stateBeforeOpen = open("response", initial, 1_000);
  assert.equal(acceptAction(context(stateBeforeOpen, { at: 999 }), request()).kind, "rejected");
  for (const at of [20_000, 20_001, 50_000]) {
    const expected = adjudicate(clock, at, { type: "alarm" });
    assert.equal(expected.kind, "timeout");
    for (const input of [request(), null, { ...request(), seat: "B" }]) {
      assert.deepEqual(acceptAction(context(clock, { at }), input), expected);
      assert.deepEqual(
        acceptAction(context(clock, { at, connection: { seat: "A", generation: 0 } }), input),
        expected,
      );
    }
  }
});

test("同時申告の一方が期限までに確定し、残りは期限ちょうどに自動処理", () => {
  const clock = open("declaration");
  const first = accepted(
    acceptAction(
      context(clock, { allowedActions: [{ type: "tenpai" }] }),
      request({ type: "tenpai" }),
    ),
  );
  const state = context(first.clock, {
    at: 10_000,
    connection: { seat: "B", generation: 1 },
    allowedActions: [{ type: "noten" }],
    accepted: [first.receipt],
  });
  const expired = acceptAction(state, request({ type: "noten" }));
  assert.equal(expired.kind, "timeout");
  assert.deepEqual(expired.expired.pending, ["B"]);
  assert.equal(expired.clock.decision, null);
  assert.equal(
    acceptAction({ ...state, clock: expired.clock }, request({ type: "noten" })).kind,
    "rejected",
  );
});

test("確定済みの再送より相手席の期限を先に処理し、その後の再送は再裁定しない", () => {
  const clock = open("declaration");
  const first = accepted(
    acceptAction(
      context(clock, { allowedActions: [{ type: "tenpai" }] }),
      request({ type: "tenpai" }),
    ),
  );
  const retry = context(first.clock, {
    at: 10_000,
    allowedActions: [],
    ownedTileIds: [],
    accepted: [first.receipt],
  });
  const due = acceptAction(retry, request({ type: "tenpai" }));
  assert.equal(due.kind, "timeout");
  assert.deepEqual(due.expired.pending, ["B"]);
  assert.equal(
    acceptAction({ ...retry, clock: due.clock }, request({ type: "tenpai" })).kind,
    "duplicate",
  );
});

test("保存候補をJSON復元し、新世代が本人の確定済み操作を再送できる", () => {
  const first = accepted(acceptAction(context(open("response")), request()));
  const restored = JSON.parse(JSON.stringify({ clock: first.clock, accepted: [first.receipt] }));
  const replaced = adjudicate(restored.clock, 2_000, {
    type: "reconnect",
    matchId: match,
    seat: "A",
    generation: 1,
  }).clock;
  const retry = context(replaced, {
    at: 3_000,
    connection: { seat: "A", generation: 2 },
    accepted: restored.accepted,
    allowedActions: [],
    ownedTileIds: [],
  });
  assert.equal(acceptAction(retry, request()).kind, "duplicate");
  assert.equal(acceptAction({ ...retry, connection }, request()).kind, "rejected");
  assert.equal(
    acceptAction({ ...retry, clock: markSettled(replaced, 2_500) }, request()).kind,
    "duplicate",
  );
});

test("T12/T16 切断期限も不正入力より先に処理し、確定済み対戦は再実行しない", () => {
  const clock = open("response");
  const missing = adjudicate(clock, 0, {
    type: "disconnect",
    matchId: match,
    seat: "B",
    generation: 1,
  }).clock;
  const expected = adjudicate(missing, 60_000, { type: "alarm" });
  assert.equal(expected.kind, "ended");
  assert.deepEqual(acceptAction(context(missing, { at: 60_000 }), null), expected);
  const done = markSettled(clock, 100);
  assert.equal(acceptAction(context(done, { at: 200 }), request()).kind, "rejected");
});
