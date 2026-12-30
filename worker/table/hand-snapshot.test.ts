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
