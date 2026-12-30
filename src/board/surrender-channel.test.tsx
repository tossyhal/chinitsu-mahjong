import { expect, it, vi } from "vitest";
import { createBoardChannel } from "./channel";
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
