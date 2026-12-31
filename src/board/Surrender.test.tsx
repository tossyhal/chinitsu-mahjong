import { renderToString } from "solid-js/web";
import { expect, it } from "vitest";
import { SurrenderBoard } from "./SurrenderBoard";
import type { BoardSnapshot } from "./protocol";
import {
  initialSurrender,
  surrenderKey,
  surrenderTransition,
  type SurrenderContext,
} from "./surrender";

const context: SurrenderContext = {
  matchId: "match",
  handId: "hand",
  version: 3,
  generation: 2,
  viewKey: "decision-1",
  connected: true,
};

it("対局盤から降参を選択でき、未接続ならボタンを無効にする", () => {
  const player = { points: 100_000, handCount: 13, riichi: null, river: [], melds: [] } as const;
  const snapshot: BoardSnapshot = {
    matchId: "match",
    handId: "hand",
    version: 3,
    board: {
      seat: "A",
      dealer: "B",
      honba: 0,
      deposits: 0,
      wallRemaining: 8,
      players: { A: player, B: player },
      status: "draw_pending",
      hand: { concealed: [], drawn: null },
    },
    decision: null,
    reserveMs: { A: 40_000, B: 40_000 },
    lastOperationId: null,
  };
  const html = renderToString(() => (
    <SurrenderBoard
      snapshot={snapshot}
      connected={false}
      generation={2}
      onConfirm={() => {}}
      onSurrender={() => false}
    />
  ));
  expect(html).toContain('aria-label="対局盤"');
  expect(html).toMatch(/<button[^>]*disabled[^>]*>降参<\/button>/);
  expect(html).not.toContain("降参を確定");
});

it("降参は確認まで送らず、取消後や連打では送らない", () => {
  const key = surrenderKey(context);
  const open = surrenderTransition(initialSurrender, { type: "open", key }, context);
  expect(open.state.phase).toBe("confirm");
  expect(open.effect).toBeUndefined();
  const cancelled = surrenderTransition(open.state, { type: "cancel", key }, context);
  expect(cancelled.state.phase).toBe("idle");
  expect(
    surrenderTransition(cancelled.state, { type: "confirm", key }, context).effect,
  ).toBeUndefined();
  const sent = surrenderTransition(open.state, { type: "confirm", key }, context);
  expect(sent.effect).toEqual({ matchId: "match", handId: "hand", version: 3 });
  expect(surrenderTransition(sent.state, { type: "confirm", key }, context).effect).toBeUndefined();
});

it("keeps the confirmation open when the same context is synchronized again", () => {
  const key = surrenderKey(context);
  const open = surrenderTransition(initialSurrender, { type: "open", key }, context);
  const duplicate = surrenderTransition(open.state, { type: "sync" }, { ...context });
  expect(duplicate.state.phase).toBe("confirm");
  expect(duplicate.effect).toBeUndefined();
  expect(surrenderTransition(duplicate.state, { type: "confirm", key }, context).effect).toEqual({
    matchId: "match",
    handId: "hand",
    version: 3,
  });
});

it("局面・世代・接続が変われば確認を破棄し、古い操作では送らない", () => {
  const key = surrenderKey(context);
  const open = surrenderTransition(initialSurrender, { type: "open", key }, context);
  for (const next of [
    { ...context, matchId: "other" },
    { ...context, handId: "other" },
    { ...context, version: 4 },
    { ...context, generation: 3 },
    { ...context, viewKey: "decision-2" },
    { ...context, connected: false },
    { ...context, generation: null },
  ]) {
    const changed = surrenderTransition(open.state, { type: "confirm", key }, next);
    expect(changed.state.phase).toBe("idle");
    expect(changed.effect).toBeUndefined();
  }
  const off = surrenderTransition(open.state, { type: "sync" }, { ...context, connected: false });
  const on = surrenderTransition(off.state, { type: "confirm", key }, context);
  expect(on.effect).toBeUndefined();
});
