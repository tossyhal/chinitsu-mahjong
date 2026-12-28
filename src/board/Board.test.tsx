import { renderToString } from "solid-js/web";
import { expect, it } from "vitest";
import { Board } from "./Board";
import {
  decisionKey,
  discardAllowed,
  initialInteraction,
  permissions,
  transition,
  type Event,
  type Interaction,
} from "./interaction";
import type { BoardSnapshot, Rank } from "./protocol";
import { TileFace, tileName, tileReading } from "./tiles";

function snapshot(
  phase: "discard" | "response" | "afterCall" | "lastDiscard" = "discard",
): BoardSnapshot {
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
      wallRemaining: phase === "lastDiscard" ? 0 : 8,
      players: { A: player, B: player },
      status: "ongoing",
      hand: {
        concealed: [1, 3, 4, 6].map((rank, index) => ({ rank: rank as Rank, id: `tile-${index}` })),
        drawn: phase === "discard" ? { rank: 5, id: "drawn" } : null,
      },
      phase:
        phase === "response" || phase === "lastDiscard"
          ? { kind: "response", discarder: "B", rank: 5, riichiPending: false }
          : { kind: "discard", seat: "A" },
    },
    decision: { receiptId: 7, openedAt: 1, deadline: 100, phase, seat: "A" },
    reserveMs: { A: 40_000, B: 40_000 },
    lastOperationId: null,
  };
}

function step(state: Interaction, board: BoardSnapshot, event: Event, connected = true) {
  return transition(state, event, board, connected);
}

it("同じ牌の2回目で打牌し、同じ受付では連打しても一度だけ確定する", () => {
  const board = snapshot();
  const key = decisionKey(board);
  const first = step(initialInteraction, board, { type: "tile", key, id: "drawn" });
  expect(first.state.draft).toEqual({ action: "discard", tileIds: ["drawn"] });
  expect(first.effect).toBeUndefined();
  const second = step(first.state, board, { type: "tile", key, id: "drawn" });
  expect(second.effect).toEqual({ action: { type: "discard" }, tileIds: ["drawn"] });
  expect(step(second.state, board, { type: "tile", key, id: "drawn" }).effect).toBeUndefined();
});

it("宣言は選択・取消の間に送信せず、確定して初めて送る", () => {
  for (const action of ["tsumo", "reach"] as const) {
    const board = snapshot();
    const key = decisionKey(board);
    let current = step(initialInteraction, board, { type: "action", key, action });
    expect(current.effect).toBeUndefined();
    if (action === "reach") {
      expect(step(current.state, board, { type: "confirm", key }).effect).toBeUndefined();
      current = step(current.state, board, { type: "tile", key, id: "tile-1" });
      expect(current.effect).toBeUndefined();
    }
    const cancelled = step(current.state, board, { type: "cancel", key });
    expect(cancelled.state.draft).toBeNull();
    expect(step(cancelled.state, board, { type: "confirm", key }).effect).toBeUndefined();
    const confirmed = step(current.state, board, { type: "confirm", key });
    expect(confirmed.effect).toEqual({
      action: { type: action },
      tileIds: action === "reach" ? ["tile-1"] : [],
    });
    expect(step(confirmed.state, board, { type: "confirm", key }).effect).toBeUndefined();
  }
});

it("正しい組と誤った組のチー、ポン、ロンは同じ手順で確定できる", () => {
  const board = snapshot("response");
  if (board.board.status !== "ongoing") throw new Error("fixture");
  board.board.hand.concealed = [
    ...board.board.hand.concealed,
    { rank: 5, id: "five-a" },
    { rank: 5, id: "five-b" },
  ];
  const key = decisionKey(board);
  for (const action of ["chi", "pon"] as const) {
    const choices =
      action === "chi"
        ? [
            ["tile-1", "tile-2"],
            ["tile-1", "tile-3"],
          ]
        : [
            ["five-a", "five-b"],
            ["tile-1", "tile-3"],
          ];
    for (const ids of choices) {
      let current = step(initialInteraction, board, { type: "action", key, action });
      expect(current.effect).toBeUndefined();
      current = step(current.state, board, { type: "tile", key, id: ids[0] });
      expect(step(current.state, board, { type: "confirm", key }).effect).toBeUndefined();
      current = step(current.state, board, { type: "tile", key, id: ids[1] });
      expect(current.effect).toBeUndefined();
      const confirmed = step(current.state, board, { type: "confirm", key });
      expect(confirmed.effect).toEqual({ action: { type: action }, tileIds: ids });
    }
  }
  const ron = step(initialInteraction, board, { type: "action", key, action: "ron" });
  expect(ron.effect).toBeUndefined();
  expect(step(ron.state, board, { type: "confirm", key }).effect).toEqual({
    action: { type: "ron" },
    tileIds: [],
  });
});

it("選択した実牌を取り消して選び直し、同一IDや所有外の牌を二重指定しない", () => {
  const board = snapshot("response");
  const key = decisionKey(board);
  let current = step(initialInteraction, board, { type: "action", key, action: "chi" });
  for (const id of ["tile-1", "tile-1", "other-player", "tile-2", "tile-3"]) {
    current = step(current.state, board, { type: "tile", key, id });
  }
  expect(current.state.draft?.tileIds).toEqual(["tile-2", "tile-3"]);
  expect(step(current.state, board, { type: "confirm", key }).effect?.tileIds).toEqual([
    "tile-2",
    "tile-3",
  ]);
});

it("見送り兼摸牌と最終打牌への見送りはそれぞれ一度だけ送る", () => {
  for (const [phase, action] of [
    ["response", "draw"],
    ["lastDiscard", "pass"],
  ] as const) {
    const board = snapshot(phase);
    const key = decisionKey(board);
    const sent = step(initialInteraction, board, { type: "action", key, action });
    expect(sent.effect).toEqual({ action: { type: action }, tileIds: [] });
    expect(step(sent.state, board, { type: "action", key, action }).effect).toBeUndefined();
  }
});

it("局面更新・切断・復帰で未確定の選択を破棄し古い受付の入力を無視する", () => {
  const board = snapshot();
  const key = decisionKey(board);
  const first = step(initialInteraction, board, { type: "tile", key, id: "drawn" });
  const next = { ...board, version: 3, decision: { ...board.decision!, receiptId: 8 } };
  const updated = step(first.state, next, { type: "sync" });
  expect(updated.state.draft).toBeNull();
  expect(step(updated.state, next, { type: "tile", key, id: "drawn" }).effect).toBeUndefined();
  const disconnected = step(first.state, board, { type: "sync" }, false);
  expect(disconnected.state.draft).toBeNull();
  expect(
    step(disconnected.state, board, { type: "tile", key, id: "drawn" }).effect,
  ).toBeUndefined();
  const sent = step(first.state, board, { type: "tile", key, id: "drawn" });
  const off = step(sent.state, board, { type: "sync" }, false);
  const on = step(off.state, board, { type: "sync" });
  expect(on.state.sent).toBe(true);
  expect(step(on.state, board, { type: "tile", key, id: "drawn" }).effect).toBeUndefined();
});

it("公開条件だけでリーチ後と鳴き直後の打牌を制限する", () => {
  const board = snapshot();
  board.board.players.A.riichi = "single";
  expect(discardAllowed(board, "tile-0")).toBe(false);
  expect(discardAllowed(board, "drawn")).toBe(true);
  expect(permissions(board, true).reach).toBe(false);
  const called = snapshot("afterCall");
  if (called.board.status !== "ongoing") throw new Error("fixture");
  called.board.players = {
    B: { ...called.board.players.B, river: [{ rank: 5, claimed: true }] },
    A: { ...called.board.players.A, melds: [{ kind: "chi", tiles: [3, 4, 5] }] },
  };
  called.board.hand.concealed = [
    { rank: 2, id: "two" },
    { rank: 5, id: "five" },
    { rank: 6, id: "six" },
  ];
  expect(["two", "five", "six"].map((id) => discardAllowed(called, id))).toEqual([
    false,
    false,
    true,
  ]);
});

it("本人の牌が異なっても操作ボタンの表示と活性は同じ", () => {
  const a = snapshot();
  const b = structuredClone(a);
  if (a.board.status !== "ongoing" || b.board.status !== "ongoing") throw new Error("fixture");
  a.board.hand.concealed = Array.from("1112345678999", (rank, index) => ({
    rank: Number(rank) as Rank,
    id: `tile-${index}`,
  }));
  b.board.hand.concealed = Array.from("1122344567899", (rank, index) => ({
    rank: Number(rank) as Rank,
    id: `tile-${index}`,
  }));
  expect(permissions(a, true)).toEqual(permissions(b, true));
  const render = (board: BoardSnapshot) =>
    renderToString(() => <Board snapshot={board} connected={true} onConfirm={() => {}} />);
  const controls = (html: string) =>
    html.match(/<div class="board-actions">([\s\S]*?)<\/div>/)?.[1];
  const left = render(a);
  const right = render(b);
  expect(controls(left)).toBeTruthy();
  expect(controls(left)).toEqual(controls(right));
  for (const label of ["リーチ", "ツモ", "ロン", "チー", "ポン", "カン"])
    expect(controls(left)).toContain(label);
  expect(left).toContain('aria-label="ツモ牌 五索（ウーソー）"');
  expect(left).not.toContain("相手の手牌 一索");
  expect(
    renderToString(() => <Board snapshot={a} connected={false} onConfirm={() => {}} />),
  ).toContain("切断中・操作できません");

  const responseA = snapshot("response");
  const responseB = structuredClone(responseA);
  if (responseB.board.status !== "ongoing") throw new Error("fixture");
  responseB.board.hand.concealed = responseB.board.hand.concealed.map((tile) => ({
    ...tile,
    rank: 9,
  }));
  expect(controls(render(responseA))).toEqual(controls(render(responseB)));
});

it("九種類の牌を異なる図柄と読み上げ名で表し、数字を併記しない", () => {
  const ranks: Rank[] = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  const faces = ranks.map((rank) => renderToString(() => <TileFace rank={rank} />));
  expect(new Set(faces).size).toBe(9);
  expect(ranks.map(tileName)).toEqual([
    "一索",
    "二索",
    "三索",
    "四索",
    "五索",
    "六索",
    "七索",
    "八索",
    "九索",
  ]);
  expect(new Set(ranks.map(tileReading)).size).toBe(9);
  expect(tileReading(1)).toContain("イーソー");
  for (const face of faces) expect(face).not.toMatch(/>\s*\d+\s*</);
});

it("相手の判断中は操作できず、宣言牌と直前の捨て牌は公開情報として示す", () => {
  const board = snapshot("response");
  if (board.board.status !== "ongoing" || board.board.phase.kind !== "response" || !board.decision)
    throw new Error("fixture");
  board.decision.seat = "B";
  board.board.phase.riichiPending = true;
  board.board.players = {
    ...board.board.players,
    B: { ...board.board.players.B, river: [{ rank: 5, claimed: false }] },
  };
  const key = decisionKey(board);
  expect(Object.values(permissions(board, true)).every((value) => !value)).toBe(true);
  expect(
    step(initialInteraction, board, { type: "action", key, action: "ron" }).effect,
  ).toBeUndefined();
  const html = renderToString(() => (
    <Board snapshot={board} connected={true} onConfirm={() => {}} />
  ));
  expect(html).toContain("リーチ宣言牌への応答中");
  expect(html).toContain('aria-label="五索（ウーソー）、直前の捨て牌"');
  expect(html).toContain("相手の判断待ち");
});

it("精算後は両手牌、点数増減と結果を表示し、未精算の流局は保留と表示する", () => {
  const initial = snapshot();
  const common = initial.board;
  const win: BoardSnapshot = {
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
  };
  const html = renderToString(() => (
    <Board snapshot={win} connected={true} onConfirm={() => {}} />
  )).replace(/<!--.*?-->/g, "");
  for (const text of ["自分のツモ", "清一色", "18,000点", "自分の手牌", "相手の手牌"])
    expect(html).toContain(text);
  const chombo: BoardSnapshot = {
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
  };
  expect(
    renderToString(() => <Board snapshot={chombo} connected={true} onConfirm={() => {}} />),
  ).toContain("誤ロン");
  if (common.status !== "ongoing") throw new Error("fixture");
  const pending: BoardSnapshot = {
    ...initial,
    decision: null,
    board: { ...common, status: "draw_pending" },
  };
  const waiting = renderToString(() => (
    <Board snapshot={pending} connected={true} onConfirm={() => {}} />
  ));
  expect(waiting).toContain("流局・精算保留");
  expect(waiting).not.toContain("相手の手牌");
});
