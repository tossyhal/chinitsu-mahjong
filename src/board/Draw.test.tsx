import { renderToString } from "solid-js/web";
import { expect, it, vi } from "vitest";
import { Result } from "../result/Result";
import { Board } from "./Board";
import { createBoardChannel } from "./channel";
import { decisionKey, initialInteraction, permissions, transition } from "./interaction";
import type { BoardSnapshot, ConfirmedInput } from "./protocol";

const player = { points: 100_000, handCount: 13, riichi: null, river: [], melds: [] } as const;

function declaration(): BoardSnapshot {
  return {
    matchId: "match",
    handId: "hand",
    version: 5,
    mode: "deathmatch",
    handNumber: 1,
    board: {
      seat: "A",
      dealer: "B",
      honba: 1,
      deposits: 0,
      wallRemaining: 0,
      players: { A: { ...player }, B: { ...player } },
      status: "draw_pending",
      hand: { concealed: [{ id: "tile", rank: 5 }], drawn: null },
    },
    decision: {
      receiptId: 8,
      openedAt: 1,
      deadline: 10_001,
      phase: "declaration",
      seat: "A",
      submitted: false,
    },
    reserveMs: { A: 40_000, B: 40_000 },
    lastOperationId: null,
  };
}

function interval(): BoardSnapshot {
  const view = declaration();
  const { seat, dealer, honba, deposits, wallRemaining, players } = view.board;
  return {
    ...view,
    board: {
      seat,
      dealer,
      honba,
      deposits,
      wallRemaining,
      players,
      status: "draw_settled",
      hands: { A: [1, 2, 3], B: [4, 5, 6] },
      outcome: {
        kind: "draw",
        declared: { A: true, B: false },
        offenders: [],
        delta: { A: 3_000, B: -3_000 },
      },
    },
    decision: {
      receiptId: 9,
      openedAt: 20,
      deadline: 20_020,
      phase: "interval",
      seat: "A",
      submitted: false,
      drawOfferedBy: null,
      canOfferDraw: true,
      canAcceptDraw: false,
    },
  };
}

class Socket extends EventTarget {
  readyState = 1;
  sent: string[] = [];
  send(value: string) {
    this.sent.push(value);
  }
  message(snapshot: unknown, generation = 1) {
    this.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({ type: "snapshot", snapshot, generation }),
      }),
    );
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
}

function command(
  view: BoardSnapshot,
  action: "tenpai" | "noten" | "offerDraw" | "nextHand" | "acceptDraw",
  operationId: string,
): ConfirmedInput {
  return {
    matchId: view.matchId,
    handId: view.handId,
    version: view.version,
    receiptId: view.decision!.receiptId,
    operationId,
    action: { type: action },
    tileIds: [],
  };
}

function render(view: BoardSnapshot) {
  return renderToString(() => (
    <Board snapshot={view} connected={true} onConfirm={() => {}} />
  )).replace(/<!--.*?-->/g, "");
}

it("流局申告と局間の残り時間には考慮時間を加えない", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(6001);
    const pending = render(declaration());
    expect(pending).toContain("残り 約4秒");
    expect(pending).not.toContain("考慮");
    vi.setSystemTime(19020);
    const between = render(interval());
    expect(between).toContain("残り 約1秒");
    expect(between).not.toContain("考慮");
  } finally {
    vi.useRealTimers();
  }
});

it("流局申告は手牌の正誤で区別せず、本人の未提出に限って選択・確定できる", () => {
  const view = declaration();
  expect(permissions(view, true)).toMatchObject({ tenpai: true, noten: true });
  const key = decisionKey(view);
  for (const action of ["tenpai", "noten"] as const) {
    const draft = transition(initialInteraction, { type: "action", key, action }, view, true);
    expect(draft.effect).toBeUndefined();
    const sent = transition(draft.state, { type: "confirm", key }, view, true);
    expect(sent.effect).toEqual({ action: { type: action }, tileIds: [] });
    expect(transition(sent.state, { type: "confirm", key }, view, true).effect).toBeUndefined();
  }
  const html = render(view);
  expect(html).toContain("聴牌");
  expect(html).toContain("ノーテン");
  expect(html).not.toContain("相手の手牌");
  const otherHand = structuredClone(view);
  if (otherHand.board.status !== "draw_pending") throw new Error("fixture");
  otherHand.board.hand.concealed = [{ id: "other", rank: 9 }];
  expect(permissions(otherHand, true)).toEqual(permissions(view, true));
  const controls = (html: string) => html.match(/aria-label="流局申告">([\s\S]*?)<\/div>/)?.[1];
  expect(controls(render(otherHand))).toEqual(controls(html));
});

it("流局申告は設定を適用し、局間の判断は即時設定でも確認を残す", () => {
  const view = declaration();
  for (const declaration of ["immediate", "hold", "double"] as const) {
    const settings = { declaration, draw: 1, discard: 2 } as const;
    for (const action of ["tenpai", "noten"] as const) {
      const event = { type: "action", action, key: decisionKey(view) } as const;
      expect(transition(initialInteraction, event, view, true, settings).effect).toEqual({
        action: { type: action },
        tileIds: [],
      });
      expect(transition(initialInteraction, event, view, false, settings).effect).toBeUndefined();
    }
    const between = interval();
    for (const action of ["nextHand", "offerDraw"] as const) {
      const event = { type: "action", action, key: decisionKey(between) } as const;
      const result = transition(initialInteraction, event, between, true, settings);
      expect(result.effect).toBeUndefined();
      expect(result.state.draft?.action).toBe(action);
    }
  }
});

it("両席の本人専用受付は同じ版・受付で独立して申告できる", () => {
  const views = [declaration(), declaration()];
  views[1].board.seat = "B";
  if (!views[1].decision) throw new Error("fixture");
  views[1].decision.seat = "B";
  for (const [index, view] of views.entries()) {
    const channel = createBoardChannel(() => {});
    const socket = new Socket();
    channel.attach(socket);
    socket.message(view);
    expect(
      channel.confirm(command(view, index === 0 ? "tenpai" : "noten", `answer-${index}`)),
    ).toBe(true);
    expect(JSON.parse(socket.sent[0])).not.toHaveProperty("seat");
    expect(render(view)).not.toContain("相手の手牌");
  }
});

it("リーチ者はノーテンを選べず、提出後・切断中も申告できない", () => {
  const view = declaration();
  view.board.players.A.riichi = "single";
  expect(permissions(view, true)).toMatchObject({ tenpai: true, noten: false });
  expect(permissions(view, false)).toMatchObject({ tenpai: false, noten: false });
  expect(render(view)).toContain("リーチのため聴牌を開示します");
  const channel = createBoardChannel(() => {});
  const socket = new Socket();
  channel.attach(socket);
  socket.message(view);
  expect(channel.confirm(command(view, "noten", "wrong"))).toBe(false);
  expect(channel.confirm(command(view, "tenpai", "correct"))).toBe(true);
  if (!view.decision || view.decision.phase !== "declaration") throw new Error("fixture");
  view.decision.submitted = true;
  expect(permissions(view, true)).toMatchObject({ tenpai: false, noten: false });
  expect(render(view)).toContain("申告済み");
});

it("流局精算は両手牌・申告・虚偽と局頭からの増減を表示する", () => {
  const view = interval();
  expect(render(view)).toContain("自分 聴牌 / 相手 ノーテン");
  expect(render(view)).toContain("+3,000点");
  if (view.board.status !== "draw_settled") throw new Error("fixture");
  for (const offenders of [["A"], ["A", "B"]] as const) {
    view.board.outcome.offenders = offenders;
    view.board.outcome.declared = { A: true, B: true };
    view.board.outcome.delta = { A: -16_000, B: 16_000 };
    const html = render(view);
    for (const text of [
      "流局",
      "虚偽",
      "自分の手牌",
      "相手の手牌",
      "-16,000点",
      "+16,000点",
      "第1局",
    ])
      expect(html).toContain(text);
  }
});

it("終局結果にも流局の開示と虚偽申告を表示する", () => {
  const view = interval();
  if (view.board.status !== "draw_settled") throw new Error("fixture");
  view.board.outcome.declared = { A: true, B: true };
  view.board.outcome.offenders = ["A"];
  const html = renderToString(() => (
    <Result
      finished={{
        seat: "A",
        status: "recorded",
        settlement: view,
        result: {
          kind: "settled",
          loser: "A",
          at: 100,
          points: { A: -1_000, B: 201_000 },
          wins: { A: 0, B: 0 },
          chombos: { A: 1, B: 0 },
          durationMs: 100,
        },
      }}
      busy={false}
      error=""
      onRefresh={() => {}}
      onLobby={() => {}}
    />
  )).replace(/<!--.*?-->/g, "");
  for (const text of ["あなたの負け", "流局", "虚偽申告", "自分の手牌", "相手の手牌"])
    expect(html).toContain(text);
});

it("デスマッチの合意引き分けは点数差があっても合意による終了と表示する", () => {
  const html = renderToString(() => (
    <Result
      finished={{
        seat: "A",
        status: "recorded",
        settlement: interval(),
        result: {
          kind: "settled",
          loser: null,
          at: 100,
          points: { A: 125_000, B: 75_000 },
          wins: { A: 1, B: 0 },
          chombos: { A: 0, B: 0 },
          durationMs: 100,
        },
      }}
      busy={false}
      error=""
      onRefresh={() => {}}
      onLobby={() => {}}
    />
  ));
  expect(html).toContain("引き分け");
  expect(html).toContain("双方の合意");
  expect(html).not.toContain("あなたの勝ち");
});

it("提案の確定後も同じ受付で次局へ進めるが、二度目の提案は送れない", () => {
  const view = interval();
  const socket = new Socket();
  const channel = createBoardChannel(() => {});
  channel.attach(socket);
  socket.message(view);
  const key = decisionKey(view);
  const draft = transition(
    initialInteraction,
    { type: "action", key, action: "offerDraw" },
    view,
    true,
  );
  const sent = transition(draft.state, { type: "confirm", key }, view, true);
  const offer = command(view, "offerDraw", "offer-1");
  expect(channel.confirm(offer)).toBe(true);
  const accepted = structuredClone(view);
  if (!accepted.decision || accepted.decision.phase !== "interval") throw new Error("fixture");
  accepted.decision.drawOfferedBy = "A";
  accepted.decision.canOfferDraw = false;
  accepted.lastOperationId = offer.operationId;
  socket.message(accepted);
  socket.message(view);
  expect(channel.state.snapshot).toEqual(accepted);
  const synced = transition(
    { ...sent.state, operationId: "offer-1" },
    { type: "sync" },
    accepted,
    true,
  );
  expect(synced.state.sent).toBe(false);
  expect(
    transition(synced.state, { type: "action", key, action: "nextHand" }, accepted, true).effect,
  ).toBeUndefined();
  const newKey = decisionKey(accepted);
  const next = transition(
    synced.state,
    { type: "action", key: newKey, action: "nextHand" },
    accepted,
    true,
  );
  expect(transition(next.state, { type: "confirm", key: newKey }, accepted, true).effect).toEqual({
    action: { type: "nextHand" },
    tileIds: [],
  });
  expect(channel.confirm(command(accepted, "offerDraw", "offer-2"))).toBe(false);
  expect(channel.confirm(command(accepted, "nextHand", "next-1"))).toBe(true);
  expect(socket.sent.map((item) => JSON.parse(item).action.type)).toEqual([
    "offerDraw",
    "nextHand",
  ]);
});

it("申告や提案の操作IDだけが先に変わる不整合な通知は採用しない", () => {
  for (const action of ["noten", "offerDraw"] as const) {
    const view = action === "noten" ? declaration() : interval();
    const channel = createBoardChannel(() => {});
    const socket = new Socket();
    channel.attach(socket);
    socket.message(view);
    expect(channel.confirm(command(view, action, "operation-1"))).toBe(true);
    socket.message({ ...view, lastOperationId: "operation-1" });
    expect(channel.state.snapshot).toEqual(view);
    const accepted = structuredClone(view);
    accepted.lastOperationId = "operation-1";
    if (accepted.decision?.phase === "declaration") accepted.decision.submitted = true;
    else if (accepted.decision?.phase === "interval") {
      accepted.decision.canOfferDraw = false;
      accepted.decision.drawOfferedBy = "A";
    } else throw new Error("fixture");
    socket.message(accepted);
    expect(channel.state.snapshot).toEqual(accepted);
    if (action === "offerDraw")
      expect(channel.confirm(command(accepted, "nextHand", "next"))).toBe(true);
  }
});

it("相手の次局確定で未達の提案が失効しても次局へ進める", () => {
  const view = interval();
  const socket = new Socket();
  const channel = createBoardChannel(() => {});
  channel.attach(socket);
  socket.message(view);
  const key = decisionKey(view);
  const draft = transition(
    initialInteraction,
    { type: "action", key, action: "offerDraw" },
    view,
    true,
  );
  const sent = transition(draft.state, { type: "confirm", key }, view, true);
  expect(channel.confirm(command(view, "offerDraw", "offer-1"))).toBe(true);
  const invalidated = structuredClone(view);
  if (!invalidated.decision || invalidated.decision.phase !== "interval")
    throw new Error("fixture");
  invalidated.decision.canOfferDraw = false;
  socket.message(invalidated);
  const synced = transition(
    { ...sent.state, operationId: "offer-1" },
    { type: "sync" },
    invalidated,
    true,
  );
  expect(synced.state.sent).toBe(false);
  expect(channel.confirm(command(invalidated, "nextHand", "next-1"))).toBe(true);
});

it("shows only an active peer offer while preserving own and submitted notices", () => {
  const view = interval();
  if (!view.decision || view.decision.phase !== "interval") throw new Error("fixture");
  view.decision.canOfferDraw = false;
  view.decision.drawOfferedBy = "B";
  view.decision.canAcceptDraw = true;
  expect(render(view)).toContain("相手が引き分けを提案");
  view.decision.canAcceptDraw = false;
  const withdrawn = render(view);
  expect(withdrawn).not.toContain("相手が引き分けを提案");
  expect(withdrawn).toContain("次局へ");
  view.decision.drawOfferedBy = "A";
  expect(render(view)).toContain("自分が引き分けを提案");
  view.decision.submitted = true;
  expect(render(view)).toContain("次局の判断は確定済みです");
  expect(render(view)).not.toContain("自分が引き分けを提案");
});

it("相手の次局確定で承認が失効しても次局へ進める", () => {
  const view = interval();
  if (!view.decision || view.decision.phase !== "interval") throw new Error("fixture");
  view.decision.canOfferDraw = false;
  view.decision.drawOfferedBy = "B";
  view.decision.canAcceptDraw = true;
  const socket = new Socket();
  const channel = createBoardChannel(() => {});
  channel.attach(socket);
  socket.message(view);
  const key = decisionKey(view);
  const draft = transition(
    initialInteraction,
    { type: "action", key, action: "acceptDraw" },
    view,
    true,
  );
  const sent = transition(draft.state, { type: "confirm", key }, view, true);
  expect(channel.confirm(command(view, "acceptDraw", "accept-1"))).toBe(true);
  const invalidated = structuredClone(view);
  if (!invalidated.decision || invalidated.decision.phase !== "interval")
    throw new Error("fixture");
  invalidated.decision.canAcceptDraw = false;
  socket.message(invalidated);
  const synced = transition(sent.state, { type: "sync" }, invalidated, true);
  expect(synced.state.sent).toBe(false);
  expect(channel.confirm(command(invalidated, "nextHand", "next-1"))).toBe(true);
});

it("他者の次局確定で提案不可なら提案せず、相手の提案には承認できる", () => {
  const view = interval();
  if (!view.decision || view.decision.phase !== "interval") throw new Error("fixture");
  view.decision.canOfferDraw = false;
  expect(permissions(view, true)).toMatchObject({
    offerDraw: false,
    nextHand: true,
    acceptDraw: false,
  });
  view.decision.drawOfferedBy = "B";
  view.decision.canAcceptDraw = true;
  expect(permissions(view, true)).toMatchObject({
    offerDraw: false,
    nextHand: true,
    acceptDraw: true,
  });
  const channel = createBoardChannel(() => {});
  const socket = new Socket();
  channel.attach(socket);
  socket.message(view);
  expect(channel.confirm(command(view, "offerDraw", "invalid"))).toBe(false);
  expect(channel.confirm(command(view, "acceptDraw", "accepted"))).toBe(true);
});

it("別の局面や受付に属する行為は送らず、局面変更後に保留入力を再送しない", () => {
  const view = declaration();
  const channel = createBoardChannel(() => {});
  const first = new Socket();
  channel.attach(first);
  first.message(view);
  expect(channel.confirm(command(view, "nextHand", "invalid"))).toBe(false);
  expect(channel.confirm(command(view, "noten", "answer"))).toBe(true);
  first.close();
  const second = new Socket();
  channel.attach(second);
  const next = interval();
  next.decision!.receiptId = view.decision!.receiptId;
  second.message(next, 2);
  expect(second.sent).toEqual([]);
  expect(channel.confirm(command(next, "tenpai", "invalid-again"))).toBe(false);
  expect(channel.confirm(command(next, "nextHand", "next"))).toBe(true);
});

it("再接続で提出済みの入力は再送せず、同じ版の古い未提出通知でも操作を復活させない", () => {
  const view = declaration();
  const channel = createBoardChannel(() => {});
  const first = new Socket();
  channel.attach(first);
  first.message(view);
  expect(channel.confirm(command(view, "noten", "answer-1"))).toBe(true);
  first.close();
  const second = new Socket();
  channel.attach(second);
  const submitted = structuredClone(view);
  if (!submitted.decision || submitted.decision.phase !== "declaration") throw new Error("fixture");
  submitted.decision.submitted = true;
  submitted.lastOperationId = "answer-1";
  second.message(submitted, 2);
  expect(second.sent).toEqual([]);
  second.message(view, 2);
  expect(channel.state.snapshot).toEqual(submitted);
  expect(channel.confirm(command(view, "tenpai", "answer-2"))).toBe(false);
});

it("共通受付中は版が同じまま元の期限・モード・考慮時間を変えない", () => {
  const view = declaration();
  const channel = createBoardChannel(() => {});
  const socket = new Socket();
  channel.attach(socket);
  socket.message(view);
  const invalid = [
    { ...view, decision: { ...view.decision!, deadline: 20_000 } },
    { ...view, decision: { ...view.decision!, openedAt: 2 } },
    { ...view, mode: "half" },
    { ...view, handNumber: 2 },
    { ...view, reserveMs: { A: 39_000, B: 40_000 } },
  ];
  for (const next of invalid) {
    socket.message(next);
    expect(channel.state.snapshot).toEqual(view);
  }
});

it("受付終了後に同じ版の古い申告受付を再表示しない", () => {
  const view = declaration();
  const channel = createBoardChannel(() => {});
  const socket = new Socket();
  channel.attach(socket);
  socket.message(view);
  const closed = { ...view, decision: null };
  socket.message(closed);
  socket.message(view);
  expect(channel.state.snapshot).toEqual(closed);
  expect(channel.confirm(command(view, "tenpai", "old"))).toBe(false);
});

it("提案の失効後に同じ版の古い承認可能な状態を再表示しない", () => {
  const view = interval();
  if (!view.decision || view.decision.phase !== "interval") throw new Error("fixture");
  view.decision.canOfferDraw = false;
  view.decision.drawOfferedBy = "B";
  view.decision.canAcceptDraw = true;
  const channel = createBoardChannel(() => {});
  const socket = new Socket();
  channel.attach(socket);
  socket.message(view);
  const closed = structuredClone(view);
  if (!closed.decision || closed.decision.phase !== "interval") throw new Error("fixture");
  closed.decision.canAcceptDraw = false;
  socket.message(closed);
  socket.message(view);
  expect(channel.state.snapshot).toEqual(closed);
  expect(channel.confirm(command(closed, "acceptDraw", "old"))).toBe(false);
});

it.each(["tenpai", "noten", "nextHand", "offerDraw", "acceptDraw"] as const)(
  "%sは切断後の同じ受付で同じ操作IDを一度だけ再送する",
  (action) => {
    const view = action === "tenpai" || action === "noten" ? declaration() : interval();
    if (action === "acceptDraw") {
      if (!view.decision || view.decision.phase !== "interval") throw new Error("fixture");
      view.decision.canOfferDraw = false;
      view.decision.canAcceptDraw = true;
      view.decision.drawOfferedBy = "B";
    }
    const channel = createBoardChannel(() => {});
    const first = new Socket();
    channel.attach(first);
    first.message(view);
    const input = command(view, action, "operation-1");
    expect(channel.confirm(input)).toBe(true);
    first.close();
    const second = new Socket();
    channel.attach(second);
    second.message(view, 2);
    expect(second.sent).toEqual([JSON.stringify(input)]);
    second.close();
    const third = new Socket();
    channel.attach(third);
    third.message(view, 3);
    expect(third.sent).toEqual([]);
  },
);

it("新局に移った後、遅れた旧局の通知と入力を採用しない", () => {
  const view = interval();
  const channel = createBoardChannel(() => {});
  const socket = new Socket();
  channel.attach(socket);
  socket.message(view);
  const key = decisionKey(view);
  const draft = transition(
    initialInteraction,
    { type: "action", key, action: "nextHand" },
    view,
    true,
  );
  const next = {
    ...view,
    handId: "hand-2",
    mode: "deathmatch" as const,
    handNumber: 2,
    version: 0,
    decision: null,
  };
  const stale = transition(draft.state, { type: "confirm", key }, next, true);
  expect(stale.state.draft).toBeNull();
  expect(stale.effect).toBeUndefined();
  socket.message(next);
  socket.message(view);
  expect(channel.state.snapshot).toEqual(next);
  expect(channel.confirm(command(view, "nextHand", "old"))).toBe(false);
});

it.each([
  ["east", 1, "東1局"],
  ["east", 2, "東2局"],
  ["half", 3, "南1局"],
  ["half", 4, "南2局"],
] as const)("%sの局数%sを%sと表示する", (mode, handNumber, label) => {
  const view = interval();
  view.mode = mode;
  view.handNumber = handNumber;
  if (!view.decision || view.decision.phase !== "interval") throw new Error("fixture");
  view.decision.canOfferDraw = false;
  const html = render(view);
  expect(html).toContain(label);
  expect(html).toContain("次局へ");
  expect(html).not.toContain("引き分けを提案");
});

it("不正な申告受付・精算・局間フラグを採用しない", () => {
  const view = declaration();
  const settled = interval();
  const bad = [
    { ...view, handNumber: 0 },
    { ...view, mode: "other" },
    { ...view, decision: { ...view.decision, seat: "B" } },
    { ...view, decision: { ...view.decision, submitted: "yes" } },
    { ...view, decision: { ...view.decision, opponentDeclaration: true } },
    { ...view, board: { ...view.board, hands: { A: [1], B: [9] } } },
    { ...settled, decision: { ...settled.decision, canOfferDraw: "yes" } },
    { ...settled, decision: { ...settled.decision, canAcceptDraw: true } },
    { ...settled, decision: { ...settled.decision, drawOfferedBy: "C" } },
    {
      ...settled,
      decision: { receiptId: 1, openedAt: 1, deadline: 2, seat: "A", phase: "discard" },
    },
    {
      ...settled,
      board: {
        ...settled.board,
        outcome: {
          kind: "draw",
          declared: { A: false, B: true },
          offenders: ["A"],
          delta: { A: 0, B: 0 },
        },
      },
    },
    {
      ...settled,
      board: {
        ...settled.board,
        outcome: {
          kind: "draw",
          declared: { A: true, B: true },
          offenders: ["A", "A"],
          delta: { A: 0, B: 0 },
        },
      },
    },
  ];
  const channel = createBoardChannel(() => {});
  const socket = new Socket();
  channel.attach(socket);
  for (const invalid of bad) {
    socket.message(invalid);
    expect(channel.state.snapshot).toBeNull();
  }
  socket.message(settled);
  expect(channel.state.snapshot).toEqual(settled);
});
