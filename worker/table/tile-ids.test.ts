import assert from "node:assert/strict";
import { test } from "node:test";
import type { RoundState } from "../../engine-wasm/src/bridge.ts";
import { roundDecision } from "./round-actions.ts";
import { seatView } from "./seat-view.ts";
import { validTileIds } from "./tile-ids.ts";

const ids = Array.from({ length: 36 }, (_, i) => (i + 10).toString(16).padStart(32, "0"));
const player = (start: number) => ({
  concealed: Array.from({ length: 13 }, (_, i) => start + i),
  drawn: null,
  river: [],
  melds: [],
  riichi: null,
});
const state: RoundState = {
  status: "ongoing",
  points: [100_000, 100_000],
  deposits: 0,
  wall_remaining: 9,
  inventory_valid: true,
  players: [{ ...player(0), drawn: 26 }, player(13)],
  phase: { kind: "discard", seat: 0, forbidden: Array(9).fill(false) },
};
const context = { dealer: "A", honba: 0 } as const;

test("tile mappings accept unique mixed-case IDs and reject malformed or sparse inputs", () => {
  const mixed = ids.map((id, i) => (i % 2 ? id.toUpperCase() : id));
  assert.equal(validTileIds(mixed), true);
  assert.ok(roundDecision(state, mixed));
  assert.equal(seatView(state, "A", { ...context, tileIds: mixed }).status, "ongoing");
  const sparse = [...ids];
  delete sparse[3];
  const invalid = [
    null,
    undefined,
    {},
    ids.slice(1),
    sparse,
    ids.with(3, ids[0].toUpperCase()),
    ids.with(3, "g".repeat(32)),
    ids.with(3, "a".repeat(31)),
  ];
  for (const value of invalid) {
    assert.equal(validTileIds(value), false);
    assert.throws(() => roundDecision(state, value as string[]), {
      name: "Error",
      message: "Invalid tile ID mapping",
    });
    assert.throws(() => seatView(state, "A", { ...context, tileIds: value as string[] }), {
      name: "TypeError",
      message: "Invalid seat view input",
    });
  }
});

test("mapping checks retain their original place in each caller", () => {
  const ended = {
    ...state,
    status: "draw_pending",
    phase: { kind: "ended", outcome: { kind: "exhaustive_draw" } },
  } as const;
  assert.equal(roundDecision(ended, null as unknown as string[]), null);
  assert.throws(() => roundDecision({ ...state, inventory_valid: false }, []), {
    name: "Error",
    message: "Invalid tile ID mapping",
  });
  assert.throws(
    () => seatView({ ...state, inventory_valid: false }, "A", { ...context, tileIds: [] }),
    {
      name: "TypeError",
      message: "Invalid seat view input",
    },
  );
});
