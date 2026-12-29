import { expect, it } from "vitest";
import { createBoardChannel } from "./channel";
import type { BoardSnapshot, ConfirmedInput } from "./protocol";

class Socket extends EventTarget {
  readyState = 1;
  sent: string[] = [];
  failSend = false;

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
