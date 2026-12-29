import { expect, expectTypeOf, it, vi } from "vitest";
import { createBoardChannel, type BoardSocket } from "./channel";
import { decisionKey, initialInteraction, transition, type Event } from "./interaction";
import type { BoardSnapshot, ConfirmedInput, Rank } from "./protocol";

class Socket extends EventTarget {
  readyState = 1;
  sent: string[] = [];
  attempts = 0;
  failSend = false;
  private messages: EventListener[] = [];
  private closes: EventListener[] = [];

  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (typeof listener === "function") {
      if (type === "message") this.messages.push(listener);
      if (type === "close") this.closes.push(listener);
    }
    super.addEventListener(type, listener, options);
  }

  send(data: string) {
    this.attempts += 1;
    if (this.failSend) throw new Error("send failed");
    this.sent.push(data);
  }

  message(value: unknown) {
    this.raw(JSON.stringify(value));
  }

  raw(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  lateMessage(value: unknown) {
    const event = new MessageEvent("message", { data: JSON.stringify(value) });
    for (const listener of this.messages) listener.call(this, event);
  }

  close(code = 1006) {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event("close"), { code }));
  }

  lateClose(code = 1006) {
    const event = Object.assign(new Event("close"), { code });
    for (const listener of this.closes) listener.call(this, event);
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

it("初回局面の後に確定入力を付加属性なしで一度だけ送る", () => {
  const observed: unknown[] = [];
  const channel = createBoardChannel((state) => observed.push(state));
  const socket = new Socket();
  expect(channel.state).toEqual({ snapshot: null, connection: "disconnected", generation: null });
  expect(channel.confirm(input())).toBe(false);
  channel.attach(socket);
  expect(channel.state.connection).toBe("connecting");
  expect(channel.confirm(input())).toBe(false);
  socket.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  expect(channel.state).toEqual({ snapshot: snapshot(), connection: "connected", generation: 1 });
  expect(channel.confirm(input())).toBe(true);
  expect(channel.confirm(input())).toBe(false);
  expect(socket.sent).toEqual([JSON.stringify(input())]);
  expect(observed.at(-1)).toEqual(channel.state);
});

it("標準WebSocketをそのまま受け取り、切断済みソケットでは同期を待たない", () => {
  expectTypeOf<WebSocket>().toMatchTypeOf<BoardSocket>();
  const channel = createBoardChannel(() => {});
  const socket = new Socket();
  socket.readyState = 3;
  channel.attach(socket);
  expect(channel.state.connection).toBe("disconnected");
  socket.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  expect(channel.state.snapshot).toBeNull();
});

it("切断後は新しい世代の初回局面を待ち、同じ操作を最大一度だけ再送する", () => {
  const channel = createBoardChannel(() => {});
  const first = new Socket();
  channel.attach(first);
  first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  const command = input();
  const original = JSON.stringify(command);
  expect(channel.confirm(command)).toBe(true);
  (command.tileIds as string[])[0] = "mutated";
  first.close();
  expect(channel.state).toEqual({
    snapshot: snapshot(),
    connection: "disconnected",
    generation: 1,
  });

  const second = new Socket();
  channel.attach(second);
  first.lateMessage({ type: "snapshot", snapshot: { ...snapshot(), version: 3 }, generation: 99 });
  first.lateClose(4001);
  second.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  expect(channel.state.connection).toBe("connecting");
  expect(second.sent).toEqual([]);
  second.message({ type: "snapshot", snapshot: snapshot(), generation: 2 });
  expect(second.sent).toEqual([original]);
  second.message({ type: "snapshot", snapshot: snapshot(), generation: 2 });
  expect(second.sent).toEqual([original]);

  second.close();
  const third = new Socket();
  channel.attach(third);
  third.message({ type: "snapshot", snapshot: snapshot(), generation: 3 });
  expect(third.sent).toEqual([]);
  third.message({
    type: "snapshot",
    snapshot: { ...snapshot(), lastOperationId: "operation-1" },
    generation: 3,
  });
  expect(channel.confirm({ ...input(), operationId: "operation-2" })).toBe(false);
});

it("同期送信失敗や送信直前の切断でも入力を保留する", () => {
  for (const failure of ["throw", "closed"] as const) {
    const channel = createBoardChannel(() => {});
    const first = new Socket();
    channel.attach(first);
    first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
    if (failure === "throw") first.failSend = true;
    else first.readyState = 3;
    expect(channel.confirm(input())).toBe(true);
    expect(channel.state.connection).toBe("disconnected");
    expect(first.sent).toEqual([]);
    const second = new Socket();
    channel.attach(second);
    second.message({ type: "snapshot", snapshot: snapshot(), generation: 2 });
    expect(second.sent).toEqual([JSON.stringify(input())]);
  }
});

it("再送そのものが失敗しても、以後の接続で自動再送を繰り返さない", () => {
  const channel = createBoardChannel(() => {});
  const first = new Socket();
  channel.attach(first);
  first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  channel.confirm(input());
  first.close();
  const second = new Socket();
  second.failSend = true;
  channel.attach(second);
  second.message({ type: "snapshot", snapshot: snapshot(), generation: 2 });
  expect(second.attempts).toBe(1);
  expect(channel.state.connection).toBe("disconnected");
  const third = new Socket();
  channel.attach(third);
  third.message({ type: "snapshot", snapshot: snapshot(), generation: 3 });
  expect(third.sent).toEqual([]);
});

it.each([
  ["対戦", (view: BoardSnapshot) => (view.matchId = "another-match")],
  ["局", (view: BoardSnapshot) => (view.handId = "another-hand")],
  ["版", (view: BoardSnapshot) => (view.version = 3)],
  ["受付", (view: BoardSnapshot) => (view.decision!.receiptId = 8)],
  ["本人の席", (view: BoardSnapshot) => (view.board.seat = "B")],
  ["判断する席", (view: BoardSnapshot) => (view.decision!.seat = "B")],
  ["受付終了", (view: BoardSnapshot) => (view.decision = null)],
  ["処理済み操作ID", (view: BoardSnapshot) => (view.lastOperationId = "operation-1")],
])("復帰後に%sが変わった、または確定済みなら再送しない", (_name, change) => {
  const channel = createBoardChannel(() => {});
  const first = new Socket();
  channel.attach(first);
  first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  channel.confirm(input());
  first.close();
  const second = new Socket();
  channel.attach(second);
  const next = snapshot();
  change(next);
  second.message({ type: "snapshot", snapshot: next, generation: 2 });
  expect(channel.state.snapshot).toEqual(next);
  expect(second.sent).toEqual([]);
});

it("違う判断の確定は拒否し、新しい受付では新しい操作を送れる", () => {
  const channel = createBoardChannel(() => {});
  const socket = new Socket();
  channel.attach(socket);
  socket.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  expect(channel.confirm({ ...input(), matchId: "other" })).toBe(false);
  expect(channel.confirm({ ...input(), handId: "other" })).toBe(false);
  expect(channel.confirm({ ...input(), version: 3 })).toBe(false);
  expect(channel.confirm({ ...input(), receiptId: 8 })).toBe(false);
  expect(socket.sent).toEqual([]);
  expect(channel.confirm(input())).toBe(true);
  const next = { ...snapshot(), version: 3, decision: { ...snapshot().decision!, receiptId: 8 } };
  socket.message({ type: "snapshot", snapshot: next, generation: 1 });
  const nextInput = { ...input(), version: 3, receiptId: 8, operationId: "operation-2" };
  expect(channel.confirm(nextInput)).toBe(true);
  expect(socket.sent).toEqual([JSON.stringify(input()), JSON.stringify(nextInput)]);
});

it("heldの後は局面が届いても勝手に再送せず、後続の切断後も再送しない", () => {
  const channel = createBoardChannel(() => {});
  const first = new Socket();
  channel.attach(first);
  first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  channel.confirm(input());
  first.message({ type: "held" });
  expect(channel.state.connection).toBe("held");
  expect(channel.confirm(input())).toBe(false);
  first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  expect(channel.state.connection).toBe("connected");
  first.close();
  const second = new Socket();
  channel.attach(second);
  second.message({ type: "snapshot", snapshot: snapshot(), generation: 2 });
  expect(second.sent).toEqual([]);
});

it.each(["replaced", "close-4001"] as const)("%s以後は入力と新接続の採用を止める", (event) => {
  const channel = createBoardChannel(() => {});
  const first = new Socket();
  channel.attach(first);
  first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  channel.confirm(input());
  if (event === "close-4001") first.close(4001);
  else first.message({ type: event });
  expect(channel.state.connection).toBe(event === "close-4001" ? "replaced" : event);
  const second = new Socket();
  channel.attach(second);
  second.message({ type: "snapshot", snapshot: snapshot(), generation: 2 });
  expect(second.sent).toEqual([]);
  expect(channel.confirm(input())).toBe(false);
  expect(channel.state.generation).toBe(1);
});

it("操作の拒否後は再送せず、局面を同期してから新しい操作を受け付ける", () => {
  const channel = createBoardChannel(() => {});
  const socket = new Socket();
  channel.attach(socket);
  socket.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  channel.confirm(input());
  socket.message({ type: "rejected" });
  expect(channel.state.connection).toBe("rejected");
  expect(channel.confirm({ ...input(), operationId: "operation-2" })).toBe(false);
  socket.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  expect(channel.state.connection).toBe("connected");
  expect(socket.sent).toEqual([JSON.stringify(input())]);
  const next = { ...input(), operationId: "operation-2" };
  expect(channel.confirm(next)).toBe(true);
  expect(socket.sent).toEqual([JSON.stringify(input()), JSON.stringify(next)]);
});

it("操作拒否後に接続し直しても、拒否された操作は再送しない", () => {
  const channel = createBoardChannel(() => {});
  const first = new Socket();
  channel.attach(first);
  first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  channel.confirm(input());
  first.message({ type: "rejected" });
  first.close();
  expect(channel.state.connection).toBe("rejected");
  const second = new Socket();
  channel.attach(second);
  second.message({ type: "snapshot", snapshot: snapshot(), generation: 2 });
  expect(channel.state.connection).toBe("connected");
  expect(second.sent).toEqual([]);
});

it("初回局面より前の復帰拒否は入力と自動復帰を停止する", () => {
  const channel = createBoardChannel(() => {});
  const first = new Socket();
  channel.attach(first);
  first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  channel.confirm(input());
  first.close();
  const second = new Socket();
  channel.attach(second);
  second.message({ type: "rejected" });
  expect(channel.state.connection).toBe("rejected");
  const third = new Socket();
  channel.attach(third);
  third.message({ type: "snapshot", snapshot: snapshot(), generation: 2 });
  expect(third.sent).toEqual([]);
  expect(channel.state.connection).toBe("rejected");
});

it("壊れたメッセージ、旧世代、同じ局の巻き戻りを無視する", () => {
  const channel = createBoardChannel(() => {});
  const socket = new Socket();
  channel.attach(socket);
  socket.raw("{");
  socket.raw(new Uint8Array([1, 2]));
  socket.message({ type: "snapshot", snapshot: snapshot(), generation: -1 });
  socket.message({ type: "snapshot", snapshot: snapshot(), generation: "1" });
  socket.message({ type: "snapshot", snapshot: { ...snapshot(), board: {} }, generation: 1 });
  socket.message({ type: "snapshot", snapshot: { ...snapshot(), decision: {} }, generation: 1 });
  expect(channel.state).toEqual({ snapshot: null, connection: "connecting", generation: null });
  socket.message({ type: "snapshot", snapshot: snapshot(), generation: 2 });
  socket.message({ type: "snapshot", snapshot: { ...snapshot(), version: 3 }, generation: 1 });
  socket.message({ type: "snapshot", snapshot: { ...snapshot(), version: 3 }, generation: 3 });
  socket.message({ type: "snapshot", snapshot: { ...snapshot(), version: 1 }, generation: 2 });
  expect(channel.state).toEqual({ snapshot: snapshot(), connection: "connected", generation: 2 });
});

it("流局保留・精算済みの各形式の本人向け局面も受け付ける", () => {
  const initial = snapshot();
  if (initial.board.status !== "ongoing") throw new Error("fixture");
  const common = initial.board;
  const views: BoardSnapshot[] = [
    { ...initial, decision: null, board: { ...common, status: "draw_pending" } },
    {
      ...initial,
      decision: null,
      board: {
        ...common,
        status: "win_settled",
        hands: { A: [1, 2, 3], B: [4, 5, 6] },
        outcome: {
          kind: "win",
          winner: "A",
          method: "tsumo",
          rank: 5,
          scoring: {
            kind: "normal",
            yaku: ["chinitsu"],
            han: 6,
            payment: 18_000,
            depositPoints: 0,
            shape: { kind: "seven_pairs", pairs: [1, 2, 3, 4, 5, 6, 7], winningPair: 0 },
          },
          delta: { A: 18_000, B: -18_000 },
        },
      },
    },
    {
      ...initial,
      decision: null,
      board: {
        ...common,
        status: "win_settled",
        hands: { A: [1, 2, 3], B: [4, 5, 6] },
        outcome: {
          kind: "win",
          winner: "B",
          method: "ron",
          rank: 5,
          scoring: {
            kind: "yakuman",
            yakuman: ["nine_gates"],
            multiplier: 1,
            payment: 32_000,
            depositPoints: 1_000,
            shape: { kind: "standard", pair: 1, melds: [[2, 3, 4]], winning: "pair" },
          },
          delta: { A: -32_000, B: 33_000 },
        },
      },
    },
    {
      ...initial,
      decision: null,
      board: {
        ...common,
        status: "chombo",
        hands: { A: [1], B: [2] },
        outcome: {
          kind: "chombo",
          offender: "B",
          reason: "invalid_ron",
          payment: 32_000,
          delta: { A: 32_000, B: -32_000 },
        },
      },
    },
  ];
  for (const view of views) {
    const channel = createBoardChannel(() => {});
    const socket = new Socket();
    channel.attach(socket);
    socket.message({ type: "snapshot", snapshot: view, generation: 1 });
    expect(channel.state).toEqual({ snapshot: view, connection: "connected", generation: 1 });
  }
});

it("手牌が異なっても確定前には送らず、確定と復帰の通信回数を変えず記録もしない", () => {
  const logs = ["log", "warn", "error"].map((level) =>
    vi.spyOn(console, level as "log" | "warn" | "error").mockImplementation(() => {}),
  );
  try {
    const outputs = [1, 9].map((tileRank) => {
      const channel = createBoardChannel(() => {});
      const first = new Socket();
      const view = snapshot();
      if (view.board.status !== "ongoing") throw new Error("fixture");
      view.board.hand.concealed = [{ rank: tileRank as 1 | 9, id: "private-tile" }];
      channel.attach(first);
      first.message({ type: "snapshot", snapshot: view, generation: 1 });
      expect(first.sent).toEqual([]);
      const command: ConfirmedInput = { ...input(), action: { type: "tsumo" }, tileIds: [] };
      channel.confirm(command);
      first.close();
      const second = new Socket();
      channel.attach(second);
      second.message({ type: "snapshot", snapshot: view, generation: 2 });
      return [first.sent, second.sent];
    });
    expect(outputs[0]).toEqual(outputs[1]);
    expect(outputs[0].map((messages) => messages.length)).toEqual([1, 1]);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  } finally {
    for (const log of logs) log.mockRestore();
  }
});

it("槓の副露・加槓の応答局面・誤槓の結果を受信し、不正な形式を無視する", () => {
  const initial = snapshot();
  const melds = [
    { kind: "chi", tiles: [1, 2, 3] },
    { kind: "pon", tiles: [4, 4, 4] },
    { kind: "openKan", tiles: [5, 5, 5, 5] },
    { kind: "closedKan", tiles: [6, 6, 6, 6] },
    { kind: "addedKan", tiles: [7, 7, 7, 7] },
  ];
  const robKan = {
    ...initial,
    board: {
      ...initial.board,
      players: {
        ...initial.board.players,
        B: { ...initial.board.players.B, melds },
      },
      phase: { kind: "robKan", declarer: "B", rank: 4, ponId: "1" },
    },
    decision: { ...initial.decision!, phase: "robKan" },
  };
  const channel = createBoardChannel(() => {});
  const socket = new Socket();
  channel.attach(socket);
  const receive = (view: unknown) =>
    socket.message({ type: "snapshot", snapshot: view, generation: 1 });
  receive(robKan);
  expect(channel.state.snapshot).toEqual(robKan);

  const broken = [
    { ...robKan.board.phase, ponId: "" },
    { ...robKan.board.phase, declarer: "C" },
    { ...robKan.board.phase, rank: 10 },
  ];
  for (const phase of broken) {
    receive({ ...robKan, version: 3, board: { ...robKan.board, phase } });
    expect(channel.state.snapshot).toEqual(robKan);
  }
  for (const meld of [
    { kind: "closedKan", tiles: [6, 6, 6] },
    { kind: "pon", tiles: [4, 4, 4, 4] },
    { kind: "openKan", tiles: [5, 5, 5, 10] },
    { kind: "unknown", tiles: [5, 5, 5, 5] },
  ]) {
    receive({
      ...robKan,
      version: 3,
      board: {
        ...robKan.board,
        players: { ...robKan.board.players, B: { ...robKan.board.players.B, melds: [meld] } },
      },
    });
    expect(channel.state.snapshot).toEqual(robKan);
  }
  const chombo = {
    ...robKan,
    version: 3,
    decision: null,
    board: {
      ...robKan.board,
      status: "chombo",
      hands: { A: [1], B: [2] },
      outcome: {
        kind: "chombo",
        offender: "A",
        reason: "invalid_kan",
        payment: 48_000,
        delta: { A: -48_000, B: 48_000 },
      },
    },
  };
  receive(chombo);
  expect(channel.state.snapshot).toEqual(chombo);
});

it("槓の和了形は面子を3枚で受け取り、4枚の和了形を拒否する", () => {
  const initial = snapshot();
  const win = {
    ...initial,
    decision: null,
    board: {
      ...initial.board,
      status: "win_settled",
      hands: { A: [1], B: [2] },
      outcome: {
        kind: "win",
        winner: "A",
        method: "tsumo",
        rank: 5,
        scoring: {
          kind: "yakuman",
          yakuman: ["suukantsu"],
          multiplier: 1,
          payment: 48_000,
          depositPoints: 0,
          shape: {
            kind: "standard",
            pair: 5,
            melds: [
              [1, 1, 1],
              [2, 2, 2],
              [3, 3, 3],
              [4, 4, 4],
            ],
            winning: "pair",
          },
        },
        delta: { A: 48_000, B: -48_000 },
      },
    },
  };
  const channel = createBoardChannel(() => {});
  const socket = new Socket();
  channel.attach(socket);
  socket.message({ type: "snapshot", snapshot: win, generation: 1 });
  expect(channel.state.snapshot).toEqual(win);
  const invalid = structuredClone(win);
  invalid.version = 3;
  invalid.board.outcome.scoring.shape.melds[0].push(1);
  socket.message({ type: "snapshot", snapshot: invalid, generation: 1 });
  expect(channel.state.snapshot).toEqual(win);
});

it("槓と加槓への応答は選択中に通信せず、確定または見送りを一度だけ送る", () => {
  for (const action of ["openKan", "closedKan", "addedKan", "ron", "pass"] as const) {
    const view = snapshot();
    if (view.board.status !== "ongoing" || !view.decision) throw new Error("fixture");
    view.board.hand.concealed = [1, 2, 3, 4].map((rank) => ({
      rank: rank as Rank,
      id: `tile-${rank}`,
    }));
    if (action === "openKan") {
      view.board.phase = { kind: "response", discarder: "B", rank: 5, riichiPending: false };
      view.decision.phase = "response";
    } else if (action === "ron" || action === "pass") {
      view.board.phase = { kind: "robKan", declarer: "B", rank: 5, ponId: "0" };
      view.decision.phase = "robKan";
    } else if (action === "addedKan") {
      view.board.players = {
        ...view.board.players,
        A: { ...view.board.players.A, melds: [{ kind: "pon", tiles: [5, 5, 5] }] },
      };
    }
    const channel = createBoardChannel(() => {});
    const socket = new Socket();
    channel.attach(socket);
    socket.message({ type: "snapshot", snapshot: view, generation: 1 });
    const key = decisionKey(view);
    let state = initialInteraction;
    const apply = (event: Event) => {
      const result = transition(state, event, view, true);
      state = result.state;
      return result.effect;
    };
    let effect;
    if (action === "pass") {
      effect = apply({ type: "action", key, action });
    } else {
      if (action !== "ron") {
        expect(apply({ type: "action", key, action: "kan" })).toBeUndefined();
        expect(
          action === "addedKan"
            ? apply({ type: "addedKan", key, ponId: "0" })
            : apply({ type: "action", key, action }),
        ).toBeUndefined();
        const count = action === "openKan" ? 3 : action === "closedKan" ? 4 : 1;
        for (let i = 1; i <= count; i++)
          expect(apply({ type: "tile", key, id: `tile-${i}` })).toBeUndefined();
      } else {
        expect(apply({ type: "action", key, action })).toBeUndefined();
      }
      expect(socket.sent).toEqual([]);
      effect = apply({ type: "confirm", key });
    }
    expect(effect).toBeDefined();
    const command = { ...input(), ...effect! };
    expect(channel.confirm(command)).toBe(true);
    expect(channel.confirm(command)).toBe(false);
    expect(socket.sent).toEqual([JSON.stringify(command)]);
  }
});

it("正誤の異なる各槓は選択・取消・確定・復帰で同じ種類と回数だけ通信する", () => {
  for (const action of ["openKan", "closedKan", "addedKan"] as const) {
    const transcripts = [false, true].map((wrong) => {
      const view = snapshot();
      if (view.board.status !== "ongoing" || !view.decision) throw new Error("fixture");
      const ranks: Rank[] = wrong ? [1, 2, 3] : [5, 5, 5];
      view.board.hand.concealed = ranks.map((rank, index) => ({ rank, id: `tile-${index}` }));
      if (action === "openKan") {
        view.board.hand.drawn = null;
        view.board.phase = { kind: "response", discarder: "B", rank: 5, riichiPending: false };
        view.decision.phase = "response";
      } else if (action === "closedKan") {
        view.board.hand.drawn = { rank: 5, id: "drawn" };
      } else {
        view.board.hand.concealed = [view.board.hand.concealed[0]];
        view.board.hand.drawn = { rank: 9, id: "drawn" };
        view.board.players = {
          ...view.board.players,
          A: { ...view.board.players.A, melds: [{ kind: "pon", tiles: [5, 5, 5] }] },
        };
      }
      const channel = createBoardChannel(() => {});
      const first = new Socket();
      channel.attach(first);
      first.message({ type: "snapshot", snapshot: view, generation: 1 });
      const key = decisionKey(view);
      let state = initialInteraction;
      const apply = (event: Event) => {
        const next = transition(state, event, view, true);
        state = next.state;
        return next.effect;
      };
      const choose = () => {
        expect(apply({ type: "action", key, action: "kan" })).toBeUndefined();
        expect(
          action === "addedKan"
            ? apply({ type: "addedKan", key, ponId: "0" })
            : apply({ type: "action", key, action }),
        ).toBeUndefined();
        const tiles =
          action === "openKan"
            ? ["tile-0", "tile-1", "tile-2"]
            : action === "closedKan"
              ? ["tile-0", "tile-1", "tile-2", "drawn"]
              : ["tile-0"];
        for (const id of tiles) expect(apply({ type: "tile", key, id })).toBeUndefined();
      };
      choose();
      expect(apply({ type: "cancel", key })).toBeUndefined();
      choose();
      expect(first.sent).toEqual([]);
      const effect = apply({ type: "confirm", key });
      expect(effect).toBeDefined();
      expect(channel.confirm({ ...input(), ...effect! })).toBe(true);
      first.close();
      const second = new Socket();
      channel.attach(second);
      second.message({ type: "snapshot", snapshot: view, generation: 2 });
      return [first.sent, second.sent];
    });
    expect(transcripts[0]).toEqual(transcripts[1]);
    expect(transcripts[0].map((messages) => messages.length)).toEqual([1, 1]);
  }
});

it("局面の通知中に新しく確定した操作を再送として重ねない", () => {
  const socket = new Socket();
  const channel = createBoardChannel((state) => {
    if (state.connection === "connected") channel.confirm(input());
  });
  channel.attach(socket);
  socket.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  expect(socket.sent).toEqual([JSON.stringify(input())]);
});

it("送信失敗後、接続を切り替える前に届いた失効通知を尊重する", () => {
  for (const event of ["replaced", "close-4001"] as const) {
    const channel = createBoardChannel(() => {});
    const first = new Socket();
    channel.attach(first);
    first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
    first.failSend = true;
    channel.confirm(input());
    expect(channel.state.connection).toBe("disconnected");
    first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
    expect(channel.state.connection).toBe("disconnected");
    if (event === "close-4001") first.close(4001);
    else first.message({ type: "replaced" });
    expect(channel.state.connection).toBe("replaced");
    const second = new Socket();
    channel.attach(second);
    second.message({ type: "snapshot", snapshot: snapshot(), generation: 2 });
    expect(second.sent).toEqual([]);
  }
});

it("破棄後は局面・世代・保留入力を破棄し、遅着イベントも無視する", () => {
  const seen: string[] = [];
  const channel = createBoardChannel((state) => seen.push(state.connection));
  const socket = new Socket();
  channel.attach(socket);
  socket.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  channel.confirm(input());
  channel.dispose();
  socket.lateMessage({ type: "snapshot", snapshot: snapshot(), generation: 2 });
  socket.lateClose(4001);
  const next = new Socket();
  channel.attach(next);
  next.message({ type: "snapshot", snapshot: snapshot(), generation: 2 });
  channel.dispose();
  expect(channel.state).toEqual({ snapshot: null, connection: "disposed", generation: null });
  expect(channel.confirm(input())).toBe(false);
  expect(next.sent).toEqual([]);
  expect(seen).toEqual(["connecting", "connected", "disposed"]);
});

it("復帰通知のコールバック中に破棄されたら再送しない", () => {
  const first = new Socket();
  const channel = createBoardChannel((state) => {
    if (state.generation === 2 && state.connection === "connected") channel.dispose();
  });
  channel.attach(first);
  first.message({ type: "snapshot", snapshot: snapshot(), generation: 1 });
  channel.confirm(input());
  first.close();
  const second = new Socket();
  channel.attach(second);
  second.message({ type: "snapshot", snapshot: snapshot(), generation: 2 });
  expect(channel.state.connection).toBe("disposed");
  expect(second.sent).toEqual([]);
});
