import { expect, it, vi } from "vitest";
import { createBoardChannel } from "./channel";
import {
  decisionKey,
  initialInteraction,
  sendConfirmation,
  transition,
  type Event,
  type Interaction,
} from "./interaction";
import type { BoardSnapshot, ConfirmedInput } from "./protocol";

class Socket extends EventTarget {
  readyState = 1;
  sent: string[] = [];
  failSend = false;
  private messages: EventListener[] = [];

  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (type === "message" && typeof listener === "function") this.messages.push(listener);
    super.addEventListener(type, listener, options);
  }

  send(data: string) {
    if (this.failSend) throw new Error("send failed");
    this.sent.push(data);
  }

  message(value: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
  }

  close(code = 1006) {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event("close"), { code }));
  }

  lateMessage(value: unknown) {
    const event = new MessageEvent("message", { data: JSON.stringify(value) });
    for (const listener of this.messages) listener.call(this, event);
  }
}

function snapshot(): BoardSnapshot {
  const player = { points: 100_000, handCount: 13, riichi: null, river: [], melds: [] } as const;
  return {
    matchId: "match-1",
    handId: "hand-1",
    version: 2,
    board: {
      seat: "A",
      dealer: "A",
      honba: 0,
      deposits: 0,
      wallRemaining: 8,
      players: { A: player, B: player },
      status: "ongoing",
      hand: { concealed: [{ rank: 1, id: "tile-1" }], drawn: { rank: 5, id: "drawn" } },
      phase: { kind: "discard", seat: "A" },
    },
    decision: { receiptId: 7, openedAt: 1, deadline: 100, phase: "discard", seat: "A" },
    reserveMs: { A: 40_000, B: 40_000 },
    lastOperationId: null,
  };
}

function input(): ConfirmedInput {
  return {
    matchId: "match-1",
    handId: "hand-1",
    version: 2,
    receiptId: 7,
    operationId: "operation-1",
    action: { type: "discard" },
    tileIds: ["drawn"],
  };
}

it("T17 権限照合で降参が拒否されても、局面の再受信後は同じ受付で打牌できる", () => {
  const channel = createBoardChannel(() => {});
  const socket = new Socket();
  channel.attach(socket);
  const frame = { type: "snapshot", snapshot: snapshot(), generation: 1 };
  socket.message(frame);
  expect(channel.surrender({ matchId: "match-1", handId: "hand-1", version: 2 })).toBe(true);
  socket.message({ type: "rejected" });
  expect(channel.confirm(input())).toBe(false);
  socket.message(frame);
  expect(socket.sent).toHaveLength(1);
  expect(channel.confirm(input())).toBe(true);
});

it("降参は手番外や精算後も現局面と有効な接続に限り一度だけ送り、再送しない", () => {
  const channel = createBoardChannel(() => {});
  const first = new Socket();
  const command = { matchId: "match-1", handId: "hand-1", version: 2 };
  expect(channel.surrender(command)).toBe(false);
  channel.attach(first);
  const view = snapshot();
  view.decision!.seat = "B";
  first.message({ type: "snapshot", snapshot: view, generation: 1 });
  expect(channel.surrender({ ...command, matchId: "other" })).toBe(false);
  expect(channel.surrender({ ...command, handId: "other" })).toBe(false);
  expect(channel.surrender({ ...command, version: 1 })).toBe(false);
  expect(channel.surrender(command)).toBe(true);
  expect(channel.surrender(command)).toBe(false);
  expect(channel.confirm(input())).toBe(false);
  expect(first.sent).toEqual([JSON.stringify({ type: "surrender", ...command })]);
  first.close();
  const second = new Socket();
  channel.attach(second);
  second.message({ type: "snapshot", snapshot: view, generation: 2 });
  expect(second.sent).toEqual([]);

  const settled = snapshot();
  settled.board = {
    ...settled.board,
    status: "chombo",
    hands: { A: [], B: [] },
    outcome: {
      kind: "chombo",
      offender: "A",
      reason: "invalid_ron",
      payment: 32_000,
      delta: { A: -32_000, B: 32_000 },
    },
  };
  settled.decision = null;
  settled.version = 3;
  second.message({ type: "snapshot", snapshot: settled, generation: 2 });
  expect(channel.surrender({ ...command, version: 3 })).toBe(true);
  expect(second.sent).toEqual([JSON.stringify({ type: "surrender", ...command, version: 3 })]);
});

it("閉じたソケットには降参を送らない", () => {
  const channel = createBoardChannel(() => {});
  const socket = new Socket();
  channel.attach(socket);
  socket.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  socket.readyState = 3;
  expect(channel.surrender({ matchId: "match-1", handId: "hand-1", version: 2 })).toBe(false);
  expect(socket.sent).toEqual([]);
});

it("降参時に保留中の通常操作を破棄し、送信失敗後も降参を再送しない", () => {
  const channel = createBoardChannel(() => {});
  const first = new Socket();
  channel.attach(first);
  first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  expect(channel.confirm(input())).toBe(true);
  first.failSend = true;
  expect(channel.surrender({ matchId: "match-1", handId: "hand-1", version: 2 })).toBe(true);
  expect(channel.state.connection).toBe("disconnected");
  const second = new Socket();
  channel.attach(second);
  second.message({ type: "snapshot", snapshot: snapshot(), generation: 2 });
  expect(second.sent).toEqual([]);
});

it.each(["manual", "held", "send-failure", "disconnect"] as const)(
  "allows a fresh confirmation after surrender and %s recovery only on a new snapshot",
  (recovery) => {
    const channel = createBoardChannel(() => {});
    const first = new Socket();
    channel.attach(first);
    first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
    expect(channel.confirm(input())).toBe(true);
    if (recovery === "send-failure") first.failSend = true;
    expect(channel.surrender({ matchId: "match-1", handId: "hand-1", version: 2 })).toBe(true);
    if (recovery === "held") first.message({ type: "held" });
    if (recovery === "disconnect") first.close();
    if (recovery === "manual" || recovery === "held") channel.resync();

    const second = new Socket();
    channel.attach(second);
    first.lateMessage({ type: "snapshot", snapshot: snapshot(), generation: 99 });
    first.lateMessage({ type: "rejected" });
    second.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
    expect(channel.state.connection).toBe("connecting");
    expect(channel.confirm({ ...input(), operationId: "operation-2" })).toBe(false);
    expect(second.sent).toEqual([]);
    second.message({ type: "snapshot", snapshot: snapshot(), generation: 2 });
    expect(channel.state.connection).toBe("connected");
    expect(second.sent).toEqual([]);
    const fresh = { ...input(), operationId: "operation-2" };
    expect(channel.confirm(fresh)).toBe(true);
    expect(channel.confirm({ ...fresh, operationId: "operation-3" })).toBe(false);
    expect(second.sent).toEqual([JSON.stringify(fresh)]);
    channel.dispose();
  },
);

it.each(["before", "after"] as const)(
  "keeps acknowledged confirmations protected when acknowledgement is %s surrender",
  (when) => {
    const channel = createBoardChannel(() => {});
    const first = new Socket();
    const acknowledged = { ...snapshot(), lastOperationId: "operation-1" };
    channel.attach(first);
    first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
    expect(channel.confirm(input())).toBe(true);
    if (when === "before")
      first.message({ type: "snapshot", snapshot: acknowledged, generation: 1 });
    expect(channel.surrender({ matchId: "match-1", handId: "hand-1", version: 2 })).toBe(true);
    if (when === "after")
      first.message({ type: "snapshot", snapshot: acknowledged, generation: 1 });
    first.message({ type: "rejected" });
    first.message({ type: "snapshot", snapshot: acknowledged, generation: 1 });
    expect(channel.confirm({ ...input(), operationId: "operation-2" })).toBe(false);
    channel.resync();
    const second = new Socket();
    channel.attach(second);
    second.message({ type: "snapshot", snapshot: acknowledged, generation: 2 });
    second.message({ type: "snapshot", snapshot: snapshot(), generation: 2 });
    expect(channel.confirm({ ...input(), operationId: "operation-2" })).toBe(false);
    expect(second.sent).toEqual([]);
    channel.dispose();
  },
);

it("keeps an ambiguous rejection recoverable until a new generation confirms the receipt", () => {
  vi.useFakeTimers();
  const channel = createBoardChannel(() => {});
  try {
    const first = new Socket();
    channel.attach(first);
    first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
    expect(channel.confirm(input())).toBe(true);
    expect(channel.surrender({ matchId: "match-1", handId: "hand-1", version: 2 })).toBe(true);
    first.message({ type: "rejected" });
    first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
    expect(channel.confirm({ ...input(), operationId: "operation-2" })).toBe(false);
    vi.advanceTimersByTime(4_000);
    expect(channel.state.recoverable).toBe(true);
    channel.resync();
    const second = new Socket();
    channel.attach(second);
    second.message({ type: "snapshot", snapshot: snapshot(), generation: 2 });
    expect(second.sent).toEqual([]);
    expect(channel.confirm({ ...input(), operationId: "operation-2" })).toBe(true);
  } finally {
    channel.dispose();
    vi.useRealTimers();
  }
});

it.each(["match", "hand", "version", "receipt"] as const)(
  "does not carry the abandoned operation into a new %s",
  (changed) => {
    const channel = createBoardChannel(() => {});
    const first = new Socket();
    channel.attach(first);
    first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
    expect(channel.confirm(input())).toBe(true);
    expect(channel.surrender({ matchId: "match-1", handId: "hand-1", version: 2 })).toBe(true);
    first.close();
    const second = new Socket();
    channel.attach(second);
    const next = snapshot();
    if (changed === "match") next.matchId = "match-2";
    if (changed === "hand") next.handId = "hand-2";
    if (changed === "version") next.version = 3;
    if (changed === "receipt") next.decision!.receiptId = 8;
    second.message({ type: "snapshot", snapshot: next, generation: 2 });
    const fresh = {
      ...input(),
      matchId: next.matchId,
      handId: next.handId,
      version: next.version,
      receiptId: next.decision!.receiptId,
      operationId: "operation-2",
    };
    expect(second.sent).toEqual([]);
    expect(channel.confirm(fresh)).toBe(true);
    expect(second.sent).toEqual([JSON.stringify(fresh)]);
    channel.dispose();
  },
);

function interval(): BoardSnapshot {
  const view = snapshot();
  const { seat, dealer, honba, deposits, wallRemaining, players } = view.board;
  return {
    ...view,
    mode: "deathmatch",
    handNumber: 1,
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
      receiptId: 7,
      openedAt: 1,
      deadline: 100,
      phase: "interval",
      seat: "A",
      submitted: false,
      drawOfferedBy: null,
      canOfferDraw: true,
      canAcceptDraw: false,
    },
  };
}

function step(state: Interaction, board: BoardSnapshot, event: Event, connected = true) {
  return transition(state, event, board, connected);
}

function sentDiscard(board: BoardSnapshot): Interaction {
  const key = decisionKey(board);
  const event = { type: "tile", key, id: "drawn" } as const;
  const first = step(initialInteraction, board, event);
  const second = step(first.state, board, event);
  expect(second.effect).toEqual({ action: { type: "discard" }, tileIds: ["drawn"] });
  return { ...second.state, operationId: "operation-1" };
}

it.each([true, undefined])(
  "keeps a confirmation pending when its callback returns %s",
  (result) => {
    const board = snapshot();
    let state = sentDiscard(board);
    let error = "";
    sendConfirmation({
      operationId: "operation-1",
      confirm: () => result,
      setState: (update) => (state = update(state)),
      setError: (message) => (error = message),
    });
    expect(state.sent).toBe(true);
    expect(state.operationId).toBe("operation-1");
    expect(error).toBe("");
    expect(
      step(state, board, { type: "tile", key: decisionKey(board), id: "drawn" }).effect,
    ).toBeUndefined();
  },
);

it("observes false through the existing void-typed confirmation callback", () => {
  let state = sentDiscard(snapshot());
  let error = "";
  const onConfirm: (request: ConfirmedInput) => void = () => false;
  sendConfirmation({
    operationId: "operation-1",
    confirm: () => onConfirm(input()),
    setState: (update) => (state = update(state)),
    setError: (message) => (error = message),
  });
  expect(state).toMatchObject({ sent: false, sentAction: null, operationId: null });
  expect(error).toContain("操作を送信できませんでした");
});

it("keeps an ambiguous throwing confirmation pending and reports that its result is unknown", () => {
  const board = snapshot();
  let state = sentDiscard(board);
  let error = "";
  sendConfirmation({
    operationId: "operation-1",
    confirm: () => {
      throw new Error("unknown outcome");
    },
    setState: (update) => (state = update(state)),
    setError: (message) => (error = message),
  });
  expect(state.sent).toBe(true);
  expect(state.operationId).toBe("operation-1");
  expect(error).toContain("送信結果を確認できません");
  expect(
    step(state, board, { type: "tile", key: decisionKey(board), id: "drawn" }).effect,
  ).toBeUndefined();
});

it("does not overwrite a newer confirmed operation when the previous callback returns false", () => {
  const board = snapshot();
  let state = sentDiscard(board);
  let newer: Interaction | undefined;
  let error = "";
  sendConfirmation({
    operationId: "operation-1",
    confirm: () => {
      const nextBoard = { ...board, version: board.version + 1 };
      const result = transition(
        state,
        { type: "tile", key: decisionKey(nextBoard), id: "drawn" },
        nextBoard,
        true,
        { discard: 1, draw: 1, declaration: "dialog" },
      );
      expect(result.effect).toEqual({ action: { type: "discard" }, tileIds: ["drawn"] });
      newer = { ...result.state, operationId: "operation-2" };
      state = newer;
      return false;
    },
    setState: (update) => (state = update(state)),
    setError: (message) => (error = message),
  });
  expect(state).toBe(newer);
  expect(state.sent).toBe(true);
  expect(state.operationId).toBe("operation-2");
  expect(error).toBe("");
});

it("preserves a synchronous disconnect while releasing the explicitly refused operation", () => {
  const board = snapshot();
  let state = sentDiscard(board);
  let error = "";
  sendConfirmation({
    operationId: "operation-1",
    confirm: () => {
      state = transition(state, { type: "sync" }, board, false).state;
      return false;
    },
    setState: (update) => (state = update(state)),
    setError: (message) => (error = message),
  });
  expect(state).toMatchObject({
    connected: false,
    sent: false,
    sentAction: null,
    operationId: null,
  });
  expect(error).toContain("操作を送信できませんでした");
  expect(
    step(state, board, { type: "tile", key: decisionKey(board), id: "drawn" }, false).effect,
  ).toBeUndefined();
});

function prepareConfirmation(
  view: BoardSnapshot,
  state: Interaction,
  kind: "discard" | "interval",
) {
  const key = decisionKey(view);
  const select: Event =
    kind === "discard"
      ? { type: "tile", key, id: "drawn" }
      : { type: "action", key, action: "acceptDraw" };
  const confirm: Event = kind === "discard" ? select : { type: "confirm", key };
  const draft = transition(state, select, view, true);
  expect(draft.effect).toBeUndefined();
  const result = transition(draft.state, confirm, view, true);
  expect(result.effect).toEqual({
    action: { type: kind === "discard" ? "discard" : "acceptDraw" },
    tileIds: kind === "discard" ? ["drawn"] : [],
  });
  if (!result.effect) throw new Error("missing confirmation effect");
  return result;
}

it.each(["discard", "interval"] as const)(
  "re-enables a fresh %s after an explicitly refused confirmation and generation recovery",
  (kind) => {
    const channel = createBoardChannel(() => {});
    try {
      const first = new Socket();
      const view = kind === "discard" ? snapshot() : interval();
      channel.attach(first);
      first.message({ type: "snapshot", snapshot: view, generation: 1 });
      const original: ConfirmedInput = {
        ...input(),
        action: { type: kind === "discard" ? "discard" : "nextHand" },
        tileIds: kind === "discard" ? ["drawn"] : [],
      };
      expect(channel.confirm(original)).toBe(true);
      expect(
        channel.surrender({ matchId: view.matchId, handId: view.handId, version: view.version }),
      ).toBe(true);
      first.message({ type: "rejected" });
      first.message({ type: "snapshot", snapshot: view, generation: 1 });

      const current = structuredClone(view);
      if (kind === "interval") {
        if (current.decision?.phase !== "interval") throw new Error("fixture");
        current.decision.drawOfferedBy = "B";
        current.decision.canOfferDraw = false;
        current.decision.canAcceptDraw = true;
        first.message({ type: "snapshot", snapshot: current, generation: 1 });
      }
      expect(channel.state.snapshot).toEqual(current);
      let state = initialInteraction;
      let error = "";
      const attempted = prepareConfirmation(current, state, kind);
      const rejected: ConfirmedInput = {
        ...original,
        ...attempted.effect,
        operationId: "operation-refused",
      };
      state = { ...attempted.state, operationId: rejected.operationId };
      const confirm = vi.fn((request: ConfirmedInput) => channel.confirm(request));
      sendConfirmation({
        operationId: rejected.operationId,
        confirm: () => confirm(rejected),
        setState: (update) => (state = update(state)),
        setError: (message) => (error = message),
      });
      expect(confirm).toHaveReturnedWith(false);
      expect(first.sent).toHaveLength(2);
      expect(state.sent).toBe(false);
      expect(state.operationId).toBeNull();
      expect(error).toContain("操作を送信できませんでした");

      first.close();
      state = transition(state, { type: "sync" }, current, false).state;
      const second = new Socket();
      channel.attach(second);
      second.message({ type: "snapshot", snapshot: current, generation: 2 });
      state = transition(state, { type: "sync" }, current, true).state;
      expect(channel.state.connection).toBe("connected");
      expect(channel.state.recoverable).toBeUndefined();
      expect(second.sent).toEqual([]);
      const fresh = prepareConfirmation(current, state, kind);
      const accepted: ConfirmedInput = {
        ...rejected,
        ...fresh.effect,
        operationId: "operation-fresh",
      };
      state = { ...fresh.state, operationId: accepted.operationId };
      sendConfirmation({
        operationId: accepted.operationId,
        confirm: () => confirm(accepted),
        setState: (update) => (state = update(state)),
        setError: (message) => (error = message),
      });
      expect(confirm).toHaveReturnedWith(true);
      expect(second.sent).toEqual([JSON.stringify(accepted)]);
      const key = decisionKey(current);
      const repeat: Event =
        kind === "discard"
          ? { type: "tile", key, id: "drawn" }
          : { type: "action", key, action: "acceptDraw" };
      expect(transition(state, repeat, current, true).effect).toBeUndefined();
      expect(channel.confirm({ ...accepted, operationId: "operation-duplicate" })).toBe(false);
      expect(second.sent).toHaveLength(1);
    } finally {
      channel.dispose();
    }
  },
);

it("does not transmit repeated manual attempts before an abandoned receipt is reconciled", () => {
  const channel = createBoardChannel(() => {});
  try {
    const socket = new Socket();
    const view = snapshot();
    channel.attach(socket);
    socket.message({ type: "snapshot", snapshot: view, generation: 1 });
    expect(channel.confirm(input())).toBe(true);
    expect(
      channel.surrender({ matchId: view.matchId, handId: view.handId, version: view.version }),
    ).toBe(true);
    socket.message({ type: "rejected" });
    socket.message({ type: "snapshot", snapshot: view, generation: 1 });
    let state = initialInteraction;
    let error = "";
    for (const operationId of ["refused-1", "refused-2"]) {
      const result = prepareConfirmation(view, state, "discard");
      const command: ConfirmedInput = { ...input(), ...result.effect, operationId };
      state = { ...result.state, operationId };
      const confirm = vi.fn(() => channel.confirm(command));
      sendConfirmation({
        operationId,
        confirm,
        setState: (update) => (state = update(state)),
        setError: (message) => (error = message),
      });
      expect(confirm).toHaveReturnedWith(false);
      expect(state.sent).toBe(false);
      expect(error).toContain("操作を送信できませんでした");
    }
    expect(socket.sent).toHaveLength(2);
  } finally {
    channel.dispose();
  }
});

it("retains an ambiguously sent operation and its normal automatic retry", () => {
  const channel = createBoardChannel(() => {});
  try {
    const first = new Socket();
    const view = snapshot();
    channel.attach(first);
    first.message({ type: "snapshot", snapshot: view, generation: 1 });
    const result = prepareConfirmation(view, initialInteraction, "discard");
    const command: ConfirmedInput = { ...input(), ...result.effect };
    let state: Interaction = { ...result.state, operationId: command.operationId };
    let error = "";
    sendConfirmation({
      operationId: command.operationId,
      confirm: () => {
        expect(channel.confirm(command)).toBe(true);
        throw new Error("unknown outcome");
      },
      setState: (update) => (state = update(state)),
      setError: (message) => (error = message),
    });
    expect(first.sent).toEqual([JSON.stringify(command)]);
    expect(state.sent).toBe(true);
    expect(error).toContain("送信結果を確認できません");
    first.close();
    state = transition(state, { type: "sync" }, view, false).state;
    const second = new Socket();
    channel.attach(second);
    second.message({ type: "snapshot", snapshot: view, generation: 2 });
    state = transition(state, { type: "sync" }, view, true).state;
    expect(second.sent).toEqual([JSON.stringify(command)]);
    expect(state.sent).toBe(true);
    expect(
      transition(state, { type: "tile", key: decisionKey(view), id: "drawn" }, view, true).effect,
    ).toBeUndefined();
    expect(channel.confirm({ ...command, operationId: "fresh" })).toBe(false);
    expect(second.sent).toHaveLength(1);
  } finally {
    channel.dispose();
  }
});

it.each(["unprocessed", "acknowledged", "invalidated"] as const)(
  "reconciles an %s offer on the shared interval receipt without replay",
  (result) => {
    const channel = createBoardChannel(() => {});
    const first = new Socket();
    const view = interval();
    const offer: ConfirmedInput = { ...input(), action: { type: "offerDraw" }, tileIds: [] };
    channel.attach(first);
    first.message({ type: "snapshot", snapshot: view, generation: 1 });
    expect(channel.confirm(offer)).toBe(true);
    expect(channel.surrender({ matchId: "match-1", handId: "hand-1", version: 2 })).toBe(true);
    channel.resync();
    const second = new Socket();
    channel.attach(second);
    const next = interval();
    if (!next.decision || next.decision.phase !== "interval") throw new Error("fixture");
    if (result === "acknowledged") {
      second.message({
        type: "snapshot",
        snapshot: { ...next, lastOperationId: offer.operationId },
        generation: 2,
      });
      expect(channel.state.connection).toBe("connecting");
      next.decision.canOfferDraw = false;
      next.decision.drawOfferedBy = "A";
      next.lastOperationId = offer.operationId;
    } else if (result === "invalidated") {
      next.decision.canOfferDraw = false;
    }
    second.message({ type: "snapshot", snapshot: next, generation: 2 });
    expect(channel.state.snapshot).toEqual(next);
    expect(second.sent).toEqual([]);
    const fresh: ConfirmedInput = {
      ...offer,
      action: { type: result === "unprocessed" ? "offerDraw" : "nextHand" },
      operationId: "operation-2",
    };
    expect(channel.confirm(fresh)).toBe(true);
    expect(second.sent).toEqual([JSON.stringify(fresh)]);
    channel.dispose();
  },
);

it("does not accept a second confirmation when the new generation acknowledges the old one", () => {
  const channel = createBoardChannel(() => {});
  const first = new Socket();
  channel.attach(first);
  first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  expect(channel.confirm(input())).toBe(true);
  expect(channel.surrender({ matchId: "match-1", handId: "hand-1", version: 2 })).toBe(true);
  channel.resync();
  const second = new Socket();
  channel.attach(second);
  second.message({
    type: "snapshot",
    snapshot: { ...snapshot(), lastOperationId: "operation-1" },
    generation: 2,
  });
  expect(channel.state.connection).toBe("connected");
  expect(channel.confirm({ ...input(), operationId: "operation-2" })).toBe(false);
  expect(second.sent).toEqual([]);
  channel.dispose();
});

it("stops recovery when the new connection is rejected before its first snapshot", () => {
  vi.useFakeTimers();
  const channel = createBoardChannel(() => {});
  try {
    const first = new Socket();
    channel.attach(first);
    first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
    expect(channel.confirm(input())).toBe(true);
    expect(channel.surrender({ matchId: "match-1", handId: "hand-1", version: 2 })).toBe(true);
    first.close();
    const second = new Socket();
    channel.attach(second);
    second.message({ type: "rejected" });
    expect(channel.state.connection).toBe("rejected");
    vi.advanceTimersByTime(4_000);
    expect(channel.state.recoverable).toBeUndefined();
    const third = new Socket();
    channel.attach(third);
    third.message({ type: "snapshot", snapshot: snapshot(), generation: 3 });
    expect(channel.state.connection).toBe("rejected");
    expect(third.sent).toEqual([]);
  } finally {
    channel.dispose();
    vi.useRealTimers();
  }
});

it("stops recovery after the surrendering connection is replaced", () => {
  const channel = createBoardChannel(() => {});
  const first = new Socket();
  channel.attach(first);
  first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  expect(channel.confirm(input())).toBe(true);
  expect(channel.surrender({ matchId: "match-1", handId: "hand-1", version: 2 })).toBe(true);
  first.close(4001);
  const second = new Socket();
  channel.attach(second);
  second.message({ type: "snapshot", snapshot: snapshot(), generation: 2 });
  expect(channel.state.connection).toBe("replaced");
  expect(channel.confirm({ ...input(), operationId: "operation-2" })).toBe(false);
  expect(second.sent).toEqual([]);
  channel.dispose();
});
