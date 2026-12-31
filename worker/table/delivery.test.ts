import assert from "node:assert/strict";
import { test } from "node:test";
import { createClock } from "./deadlines.ts";
import { deliveryTarget } from "./delivery.ts";
import type { Hand } from "./hand-model.ts";
import type { AcceptedReceipt } from "./receipts.ts";

const before: Hand = {
  kind: "draw_pending",
  handId: "hand",
  startedAt: 0,
  match: { mode: "deathmatch", handNumber: 1, wins: { A: 0, B: 0 }, chombos: { A: 0, B: 0 } },
  version: 1,
  clock: { ...createClock("match", { A: 1, B: 1 }), lastReceiptId: 2 },
  accepted: [],
  replay: { order: [], dealer: 0, points: [100_000, 100_000], deposits: 0, honba: 0, actions: [] },
  tileIds: [],
};
const receipt: AcceptedReceipt = {
  matchId: "match",
  handId: "hand",
  version: 1,
  receiptId: 2,
  operationId: "op",
  seat: "A",
  action: { type: "tenpai" },
  tileIds: [],
};

test("delivery uses the persisted hand and prior hand, not a transient operation result", () => {
  const first: Hand = { ...before, accepted: [receipt] };
  assert.equal(deliveryTarget(before, first), "A");
  assert.equal(deliveryTarget(before, { ...first, accepted: [{ ...receipt, seat: "B" }] }), "B");
  assert.equal(deliveryTarget(before, { ...first, kind: "playing" }), "all");
  assert.equal(deliveryTarget(before, before), null);
  assert.equal(deliveryTarget(before, { ...first, handId: "next" }), null);
  assert.equal(
    deliveryTarget(before, { ...first, clock: { ...first.clock, lastReceiptId: 3 } }),
    null,
  );
  const ended: Hand = { ...first, clock: { ...first.clock, result: { kind: "settled", at: 100 } } };
  assert.equal(deliveryTarget(before, ended), "all");
  assert.equal(deliveryTarget(ended, ended), null);
  assert.equal(
    deliveryTarget(before, {
      ...first,
      clock: { ...first.clock, result: { kind: "invalid", at: 100, reason: "bothMissing" } },
    }),
    null,
  );
});
