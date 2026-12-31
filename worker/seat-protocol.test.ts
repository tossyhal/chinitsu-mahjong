import { expect, it, vi } from "vitest";
import type { FinalBalances, Replay, RoundState } from "../engine-wasm/src/bridge.ts";
import { createBoardChannel } from "../src/board/channel";
import type { ConfirmedInput } from "../src/board/protocol";
import { createClock } from "./table/deadlines.ts";
import { createHandFlow, type Hand, type HandStore } from "./table/hand.ts";

class MemorySocket extends EventTarget {
  readonly readyState = 1;
  readonly sent: string[] = [];

  send(data: string) {
    this.sent.push(data);
  }

  deliver(data: string) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

it("roundtrips a private seat view and a confirmed discard through the real receipt path", async () => {
  const order = Array.from({ length: 36 }, (_, index) => index);
  const tileIds = order.map((index) => ((index * 17) % 36).toString(16).padStart(32, "f"));
  const initial = {
    status: "ongoing",
    points: [100_000, 100_000],
    deposits: 0,
    wall_remaining: 9,
    inventory_valid: true,
    players: [
      { concealed: order.slice(0, 13), drawn: order[26], river: [], melds: [], riichi: null },
      { concealed: order.slice(13, 26), drawn: null, river: [], melds: [], riichi: null },
    ],
    phase: { kind: "discard", seat: 0, forbidden: Array(9).fill(false) },
  } satisfies RoundState;
  Object.assign(initial, { seed: "private-seed", wall: order.slice(27) });
  Object.assign(initial.players[1], { privateMarker: "peer-secret" });
  const afterDiscard: RoundState = {
    ...initial,
    players: [
      { ...initial.players[0], drawn: null, river: [{ tile: order[26], claimed: false }] },
      initial.players[1],
    ],
    phase: { kind: "response", discarder: 0, tile: order[26], riichi_pending: false },
  };
  const run = vi.fn((replay: Replay): RoundState => {
    if (replay.actions.length === 0) return structuredClone(initial);
    expect(replay.actions).toEqual([{ seat: 0, kind: "discard", tile: order[26] }]);
    return structuredClone(afterDiscard);
  });
  const engine = {
    run,
    finalize: (points: readonly [number, number]): FinalBalances => ({
      points: [points[0], points[1]],
      bankrupt: null,
    }),
  };
  let stored: Hand | undefined;
  let writes = 0;
  const record = (hand: Hand): undefined => {
    stored = structuredClone(hand);
    writes++;
    return undefined;
  };
  const store: HandStore = {
    save: async (hand) => {
      record(hand);
    },
    prepareOpen: async () => record,
  };
  const current = () => {
    if (!stored) throw new Error("Missing stored hand");
    return structuredClone(stored);
  };
  const flow = createHandFlow(engine, store, () => 100);
  expect(
    await flow.start(
      createClock("match-1", { A: 1, B: 1 }),
      { handId: "hand-1", dealer: "A", points: [100_000, 100_000], deposits: 0, honba: 0 },
      { order, tileIds },
    ),
  ).toBe("opened");

  const a = flow.view(current(), "A");
  const b = flow.view(current(), "B");
  const aJson = JSON.stringify(a);
  const bJson = JSON.stringify(b);
  expect(a.board.status).toBe("ongoing");
  expect(b.board.status).toBe("ongoing");
  if (a.board.status !== "ongoing" || b.board.status !== "ongoing") throw new Error("No hand");
  const expectedTiles = (ids: readonly number[]) =>
    ids
      .map((id) => ({ id: tileIds[id], rank: Math.floor(id / 4) + 1 }))
      .sort((left, right) => left.rank - right.rank || left.id.localeCompare(right.id));
  expect(a.board.hand.concealed).toEqual(expectedTiles(order.slice(0, 13)));
  expect(a.board.hand.drawn).toEqual({ id: tileIds[26], rank: 7 });
  expect(b.board.hand.concealed).toEqual(expectedTiles(order.slice(13, 26)));
  expect(b.board.hand.drawn).toBeNull();
  for (const id of tileIds.slice(13, 26)) expect(aJson).not.toContain(id);
  for (const id of [...tileIds.slice(0, 13), tileIds[26]]) expect(bJson).not.toContain(id);
  for (const id of tileIds.slice(27)) {
    expect(aJson).not.toContain(id);
    expect(bJson).not.toContain(id);
  }
  for (const secret of ['"replay"', '"order"', '"actions"', "private-seed", "peer-secret"]) {
    expect(aJson).not.toContain(secret);
    expect(bJson).not.toContain(secret);
  }

  const socket = new MemorySocket();
  const channel = createBoardChannel(() => {});
  channel.attach(socket);
  socket.deliver(JSON.stringify({ type: "snapshot", generation: 1, snapshot: a }));
  expect(channel.state).toEqual({ connection: "connected", generation: 1, snapshot: a });
  const view = channel.state.snapshot;
  if (!view?.decision || view.board.status !== "ongoing" || !view.board.hand.drawn)
    throw new Error("Missing decision or drawn tile");
  const command: ConfirmedInput = {
    matchId: view.matchId,
    handId: view.handId,
    version: view.version,
    receiptId: view.decision.receiptId,
    operationId: "operation-1",
    action: { type: "discard" },
    tileIds: [view.board.hand.drawn.id],
  };
  expect(command).toEqual({
    matchId: "match-1",
    handId: "hand-1",
    version: 0,
    receiptId: 1,
    operationId: "operation-1",
    action: { type: "discard" },
    tileIds: [tileIds[26]],
  });
  expect(channel.confirm({ ...command, receiptId: command.receiptId + 1 })).toBe(false);
  expect(channel.confirm({ ...command, handId: "stale-hand" })).toBe(false);
  expect(socket.sent).toEqual([]);
  expect(channel.confirm(command)).toBe(true);
  expect(channel.confirm(command)).toBe(false);
  expect(socket.sent).toHaveLength(1);
  const captured: unknown = JSON.parse(socket.sent[0]);
  expect(captured).toEqual(command);

  const receive = (input: unknown, seat: "A" | "B" = "A", generation = 1) =>
    flow.receive(current(), 101, { seat, generation }, input);
  const before = current();
  const beforeWrites = writes;
  for (const input of [
    { ...command, version: 1 },
    { ...command, receiptId: command.receiptId + 1 },
    { ...command, tileIds: [tileIds[13]] },
    { ...command, tileIds: [tileIds[27]] },
    { ...command, seat: "A" },
  ]) {
    expect(await receive(input)).toBe("rejected");
  }
  expect(await receive(captured, "B")).toBe("rejected");
  expect(await receive(captured, "A", 0)).toBe("rejected");
  expect(current()).toEqual(before);
  expect(writes).toBe(beforeWrites);
  expect(run.mock.calls.every(([replay]) => replay.actions.length === 0)).toBe(true);

  expect(await receive(captured)).toBe("accepted");
  const accepted = current();
  expect(accepted.version).toBe(1);
  expect(accepted.accepted).toEqual([{ ...command, seat: "A" }]);
  if (!("replay" in accepted)) throw new Error("Missing replay");
  expect(accepted.replay.actions).toEqual([{ seat: 0, kind: "discard", tile: order[26] }]);
  const afterWrites = writes;
  expect(await receive(captured)).toBe("duplicate");
  expect(await receive({ ...command, tileIds: [tileIds[0]] })).toBe("rejected");
  expect(await receive({ ...command, operationId: "stale-operation" })).toBe("rejected");
  expect(current()).toEqual(accepted);
  expect(writes).toBe(afterWrites);

  const nextA = flow.view(current(), "A");
  const nextB = flow.view(current(), "B");
  expect(nextA.lastOperationId).toBe(command.operationId);
  expect(nextB.lastOperationId).toBeNull();
  const nextBJson = JSON.stringify(nextB);
  expect(nextBJson).not.toContain(command.operationId);
  for (const id of [...tileIds.slice(0, 13), tileIds[26]]) expect(nextBJson).not.toContain(id);
  expect(nextB.decision).toMatchObject({ seat: "B", phase: "response", receiptId: 2 });
  socket.deliver(JSON.stringify({ type: "snapshot", generation: 1, snapshot: nextA }));
  expect(channel.state.snapshot).toEqual(nextA);
  expect(channel.confirm(command)).toBe(false);
  expect(socket.sent).toHaveLength(1);
  channel.dispose();
});
