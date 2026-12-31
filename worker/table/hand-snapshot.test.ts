import assert from "node:assert/strict";
import test from "node:test";
import { createClock } from "./deadlines.ts";
import { readHandSnapshot } from "./hand-snapshot.ts";

function hand() {
  return {
    kind: "playing",
    handId: "hand",
    match: { mode: "deathmatch", handNumber: 1, wins: { A: 0, B: 0 }, chombos: { A: 0, B: 0 } },
    version: 0,
    clock: createClock("match", { A: 1, B: 2 }),
    accepted: [],
    replay: { actions: [] },
    tileIds: [],
  };
}

function row(format: number, snapshot: unknown) {
  return { format, rules: "0.11", snapshot: JSON.stringify(snapshot) };
}

test("formats 1 and 2 preserve an absent startedAt and snapshot key order", () => {
  const current = hand();
  assert.deepEqual(readHandSnapshot(row(2, current)), current);
  assert.equal(JSON.stringify(readHandSnapshot(row(2, current))), JSON.stringify(current));
  const { match, ...legacy } = current;
  assert.deepEqual(readHandSnapshot(row(1, legacy)), { ...legacy, match });
  assert.equal(
    JSON.stringify(readHandSnapshot(row(1, legacy))),
    JSON.stringify({ ...legacy, match }),
  );
});

test("a finished snapshot without startedAt remains loadable", () => {
  const { handId, match, version, clock, accepted } = hand();
  const snapshot = {
    kind: "cancelled",
    handId,
    match,
    version,
    clock: { ...clock, result: { kind: "surrender", loser: "A", at: 100 } },
    accepted,
    points: [100_000, 100_000],
    deposits: 0,
  };
  assert.deepEqual(readHandSnapshot(row(2, snapshot)), snapshot);
});

test("failed resume flag is compatible with legacy snapshots and requires a disconnected seat", () => {
  const current = hand();
  const offline = { ...current.clock.connections.A, disconnectedAt: 20, failedResume: true };
  const snapshot = {
    ...current,
    clock: { ...current.clock, connections: { ...current.clock.connections, A: offline } },
  };
  assert.deepEqual(readHandSnapshot(row(2, snapshot)), snapshot);
  const { match, ...legacy } = snapshot;
  assert.deepEqual(readHandSnapshot(row(1, legacy)), { ...legacy, match });
  for (const bad of [
    { ...offline, disconnectedAt: null },
    { ...offline, failedResume: false },
    { ...offline, failedResume: 1 },
    { ...offline, failedResume: null },
  ]) {
    const corrupted = {
      ...snapshot,
      clock: { ...snapshot.clock, connections: { ...snapshot.clock.connections, A: bad } },
    };
    assert.throws(() => readHandSnapshot(row(2, corrupted)), /Invalid hand snapshot/);
  }
});

test("pending resume is compatible with old snapshots and only valid for an online new generation", () => {
  const current = hand();
  for (const seat of ["A", "B"] as const) {
    const pending = { ...current.clock.connections[seat], resumePending: true };
    const snapshot = {
      ...current,
      clock: { ...current.clock, connections: { ...current.clock.connections, [seat]: pending } },
    };
    assert.deepEqual(readHandSnapshot(row(2, snapshot)), snapshot);
    const { match, ...legacy } = snapshot;
    assert.deepEqual(readHandSnapshot(row(1, legacy)), { ...legacy, match });
    for (const bad of [
      { ...pending, disconnectedAt: 20 },
      { ...pending, generation: 0 },
      { ...pending, resumePending: false },
      { ...pending, resumePending: 1 },
      { ...pending, resumePending: null },
    ]) {
      const corrupted = {
        ...snapshot,
        clock: { ...snapshot.clock, connections: { ...snapshot.clock.connections, [seat]: bad } },
      };
      assert.throws(() => readHandSnapshot(row(2, corrupted)), /Invalid hand snapshot/);
      const { match: _, ...corruptLegacy } = corrupted;
      assert.throws(() => readHandSnapshot(row(1, corruptLegacy)), /Invalid hand snapshot/);
    }
  }
});

test("a pending both-missing resume stores only a valid original disconnect", () => {
  for (const seat of ["A", "B"] as const) {
    const peer = seat === "A" ? "B" : "A";
    const current = hand();
    const connection = {
      ...current.clock.connections[seat],
      resumePending: { disconnectedAt: 20 },
    };
    const peerConnection = { ...current.clock.connections[peer], disconnectedAt: 30 };
    const snapshot = {
      ...current,
      clock: {
        ...current.clock,
        connections: { ...current.clock.connections, [seat]: connection, [peer]: peerConnection },
      },
    };
    assert.deepEqual(readHandSnapshot(row(2, snapshot)), snapshot);
    for (const pending of [
      {},
      { disconnectedAt: -1 },
      { disconnectedAt: 0.5 },
      { disconnectedAt: null },
      { disconnectedAt: "20" },
      { disconnectedAt: 20, extra: true },
    ]) {
      const corrupted = {
        ...snapshot,
        clock: {
          ...snapshot.clock,
          connections: {
            ...snapshot.clock.connections,
            [seat]: { ...connection, resumePending: pending },
          },
        },
      };
      assert.throws(() => readHandSnapshot(row(2, corrupted)), /Invalid hand snapshot/);
    }
    const peerOnline = {
      ...snapshot,
      clock: {
        ...snapshot.clock,
        connections: {
          ...snapshot.clock.connections,
          [peer]: { ...peerConnection, disconnectedAt: null },
        },
      },
    };
    assert.throws(() => readHandSnapshot(row(2, peerOnline)), /Invalid hand snapshot/);
  }
});

test("pending presence requires a valid single absence and contains no extra fields", () => {
  for (const seat of ["A", "B"] as const) {
    const peer = seat === "A" ? "B" : "A";
    const current = hand();
    const clock = {
      ...current.clock,
      connections: {
        ...current.clock.connections,
        [peer]: { ...current.clock.connections[peer], disconnectedAt: 100 },
      },
    };
    const alarm = { ...current, clock, pendingPresence: { kind: "alarm", at: 60_100 } };
    const close = {
      ...current,
      clock,
      pendingPresence: {
        kind: "close",
        seat,
        generation: clock.connections[seat].generation,
        at: 60_100,
      },
    };
    for (const snapshot of [alarm, close])
      assert.deepEqual(readHandSnapshot(row(2, snapshot)), snapshot);
    for (const pendingPresence of [
      null,
      { kind: "alarm", at: 60_099 },
      { kind: "alarm", at: 60_100, extra: "not allowed" },
      { kind: "close", seat, generation: -1, at: 60_100 },
      { kind: "close", seat, generation: clock.connections[seat].generation, at: 60_099 },
      {
        kind: "close",
        seat,
        generation: clock.connections[seat].generation,
        at: 60_100,
        extra: "not allowed",
      },
      { kind: "unknown", at: 60_100 },
    ])
      assert.throws(
        () => readHandSnapshot(row(2, { ...current, clock, pendingPresence })),
        /Invalid hand snapshot/,
      );
    const invalidClock = {
      ...clock,
      connections: {
        ...clock.connections,
        [seat]: { ...clock.connections[seat], resumePending: true },
      },
    };
    for (const pendingPresence of [alarm.pendingPresence, close.pendingPresence])
      assert.throws(
        () => readHandSnapshot(row(2, { ...current, clock: invalidClock, pendingPresence })),
        /Invalid hand snapshot/,
      );
  }
});

test("automatic replay actions need not have an accepted receipt", () => {
  const current = hand();
  const snapshot = {
    ...current,
    version: 1,
    clock: { ...current.clock, handId: "hand", lastReceiptId: 1 },
    replay: { actions: [{ type: "automatic" }] },
  };
  assert.deepEqual(readHandSnapshot(row(2, snapshot)), snapshot);
});

test("a pending declaration can have an accepted receipt without a replay action", () => {
  const current = hand();
  const snapshot = {
    ...current,
    kind: "draw_pending",
    clock: {
      ...current.clock,
      handId: "hand",
      lastReceiptId: 1,
      decision: {
        handId: "hand",
        receiptId: 1,
        version: 0,
        phase: "declaration",
        pending: ["B"],
        openedAt: 100,
        deadline: 10_100,
      },
    },
    accepted: [
      {
        matchId: "match",
        handId: "hand",
        seat: "A",
        version: 0,
        receiptId: 1,
        operationId: "op",
        action: { type: "tenpai" },
      },
    ],
  };
  assert.deepEqual(readHandSnapshot(row(2, snapshot)), snapshot);
});
