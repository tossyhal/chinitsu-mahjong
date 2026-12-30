import { renderToString } from "solid-js/web";
import { expect, it, vi } from "vitest";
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
      players: { A: { ...player }, B: { ...player } },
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

it("1回打牌は打牌可能な実牌だけを即確定し、宣言の使用牌は選び直せる", () => {
  const board = snapshot();
  const key = decisionKey(board);
  const settings = { discard: 1, draw: 2, declaration: "immediate" } as const;
  const input = (state: Interaction, event: Event) =>
    transition(state, event, board, true, settings);
  const tile = { type: "tile", key, id: "tile-1" } as const;
  expect(input(initialInteraction, { ...tile, id: "missing" }).effect).toBeUndefined();
  const discard = input(initialInteraction, tile);
  expect(discard.effect).toEqual({ action: { type: "discard" }, tileIds: [tile.id] });
  expect(input(discard.state, tile).effect).toBeUndefined();
  const reach = input(initialInteraction, { type: "action", key, action: "reach" });
  expect(reach.effect).toBeUndefined();
  expect(input(reach.state, { type: "confirm", key }).effect).toBeUndefined();
  const first = input(reach.state, tile);
  const changed = input(first.state, { ...tile, id: "drawn" });
  expect(first.effect).toBeUndefined();
  expect(changed.effect).toBeUndefined();
  expect(input(changed.state, { type: "confirm", key }).effect).toEqual({
    action: { type: "reach" },
    tileIds: ["drawn"],
  });
});

it("2回摸牌は取消・別の操作・切断・局面更新で1回目を破棄し、最終打の見送りには適用しない", () => {
  const board = snapshot("response");
  const key = decisionKey(board);
  const settings = { discard: 2, draw: 2, declaration: "dialog" } as const;
  const draw = (state: Interaction, view = board) =>
    transition(
      state,
      { type: "action", key: decisionKey(view), action: "draw" },
      view,
      true,
      settings,
    );
  const first = draw(initialInteraction);
  expect(first.effect).toBeUndefined();
  expect(first.state.draft?.action).toBe("draw");
  const second = draw(first.state);
  expect(second.effect).toEqual({ action: { type: "draw" }, tileIds: [] });
  expect(draw(second.state).effect).toBeUndefined();
  expect(step(first.state, board, { type: "confirm", key }).effect).toBeUndefined();
  for (const state of [
    step(first.state, board, { type: "cancel", key }).state,
    step(first.state, board, { type: "action", action: "ron", key }).state,
    step(first.state, board, { type: "sync" }, false).state,
  ])
    expect(draw(state).effect).toBeUndefined();
  expect(draw(first.state, { ...board, version: 3 }).effect).toBeUndefined();
  const last = snapshot("lastDiscard");
  expect(
    transition(
      first.state,
      { type: "action", action: "pass", key: decisionKey(last) },
      last,
      true,
      settings,
    ).effect?.action.type,
  ).toBe("pass");
});

it("ツモ・ロンは確認方式だけがダイアログを開き、他は指定操作の完了時に一度だけ送る", () => {
  for (const action of ["tsumo", "ron"] as const) {
    const board = snapshot(action === "tsumo" ? "discard" : "response");
    const event = { type: "action", key: decisionKey(board), action } as const;
    for (const declaration of ["dialog", "double", "hold", "immediate"] as const) {
      const settings = { declaration, draw: 1, discard: 2 } as const;
      const result = transition(initialInteraction, event, board, true, settings);
      if (declaration === "dialog") {
        expect(result.effect).toBeUndefined();
        expect(result.state.draft?.action).toBe(action);
      } else {
        expect(result.effect).toEqual({ action: { type: action }, tileIds: [] });
        expect(transition(result.state, event, board, true, settings).effect).toBeUndefined();
      }
    }
  }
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

it("三種類の槓は正誤によらず自由に選び直してから確定できる", () => {
  for (const action of ["openKan", "closedKan", "addedKan"] as const) {
    const board = snapshot(action === "openKan" ? "response" : "discard");
    if (board.board.status !== "ongoing") throw new Error("fixture");
    board.board.players = {
      ...board.board.players,
      A: {
        ...board.board.players.A,
        melds: [
          { kind: "closedKan", tiles: [9, 9, 9, 9] },
          ...(action === "addedKan" ? [{ kind: "pon" as const, tiles: [5, 5, 5] as Rank[] }] : []),
        ],
      },
    };
    const count = action === "openKan" ? 3 : action === "closedKan" ? 4 : 1;
    board.board.hand.concealed = [
      ...Array.from({ length: count }, (_, i) => ({ rank: 5 as const, id: `five-${i + 1}` })),
      { rank: 3, id: "wrong" },
    ];
    board.board.hand.drawn = action === "openKan" ? null : { rank: 6, id: "drawn" };
    const key = decisionKey(board);
    for (const wrong of [false, true]) {
      let current = step(initialInteraction, board, { type: "action", key, action: "kan" });
      expect(current.effect).toBeUndefined();
      current =
        action === "addedKan"
          ? step(current.state, board, { type: "addedKan", key, ponId: "1" })
          : step(current.state, board, { type: "action", key, action });
      expect(current.effect).toBeUndefined();
      expect(step(current.state, board, { type: "confirm", key }).effect).toBeUndefined();
      const ids = Array.from({ length: count }, (_, i) =>
        wrong && i === count - 1 ? "wrong" : `five-${i + 1}`,
      );
      for (const id of ids) {
        current = step(current.state, board, { type: "tile", key, id });
        expect(current.effect).toBeUndefined();
      }
      const cancelled = step(current.state, board, { type: "cancel", key });
      expect(cancelled.state.draft).toBeNull();
      expect(step(cancelled.state, board, { type: "confirm", key }).effect).toBeUndefined();
      const confirmed = step(current.state, board, { type: "confirm", key });
      expect(confirmed.effect).toEqual({
        action: action === "addedKan" ? { type: action, ponId: "1" } : { type: action },
        tileIds: ids,
      });
      expect(step(confirmed.state, board, { type: "confirm", key }).effect).toBeUndefined();
    }
  }
});

it("槓の受付と門前は公開副露・リーチ・山・成立済みの槓だけで決まる", () => {
  const board = snapshot();
  if (board.board.status !== "ongoing") throw new Error("fixture");
  board.board.players = {
    ...board.board.players,
    A: { ...board.board.players.A, melds: [{ kind: "closedKan", tiles: [1, 1, 1, 1] }] },
  };
  expect(permissions(board, true)).toMatchObject({ reach: true, closedKan: true, addedKan: false });
  board.board.players.A.riichi = "single";
  expect(permissions(board, true)).toMatchObject({
    reach: false,
    closedKan: true,
    addedKan: false,
  });
  const key = decisionKey(board);
  let current = step(initialInteraction, board, { type: "action", key, action: "closedKan" });
  for (const id of ["tile-0", "tile-1", "tile-2", "tile-3"])
    current = step(current.state, board, { type: "tile", key, id });
  expect(step(current.state, board, { type: "confirm", key }).effect?.tileIds).toEqual([
    "tile-0",
    "tile-1",
    "tile-2",
    "tile-3",
  ]);
  board.board.players.A.riichi = null;
  board.board.players = {
    A: { ...board.board.players.A, melds: [{ kind: "pon", tiles: [5, 5, 5] }] },
    B: {
      ...board.board.players.B,
      melds: [
        { kind: "openKan", tiles: [2, 2, 2, 2] },
        { kind: "addedKan", tiles: [3, 3, 3, 3] },
        { kind: "closedKan", tiles: [4, 4, 4, 4] },
        { kind: "closedKan", tiles: [6, 6, 6, 6] },
      ],
    },
  };
  expect(permissions(board, true)).toMatchObject({
    reach: false,
    kan: false,
    closedKan: false,
    addedKan: false,
  });
  board.board.players.B.melds = board.board.players.B.melds.slice(0, 3);
  expect(permissions(board, true)).toMatchObject({ kan: true, closedKan: true, addedKan: true });
  board.board.wallRemaining = 0;
  expect(permissions(board, true)).toMatchObject({ kan: false, closedKan: false, addedKan: false });
  const afterCall = snapshot("afterCall");
  expect(permissions(afterCall, true)).toMatchObject({
    kan: false,
    closedKan: false,
    addedKan: false,
  });
  const response = snapshot("response");
  expect(permissions(response, true)).toMatchObject({ kan: true, openKan: true });
  response.board.players = board.board.players;
  response.board.players.B.melds = [
    ...response.board.players.B.melds,
    { kind: "closedKan", tiles: [6, 6, 6, 6] },
  ];
  expect(permissions(response, true)).toMatchObject({ kan: false, openKan: false });
  response.board.players.B.melds = [];
  response.board.players.A.riichi = "single";
  expect(permissions(response, true)).toMatchObject({ kan: false, openKan: false });
});

it("公開済みの4面子に新しい面子は追加できないが、既存のポンには加槓できる", () => {
  for (const phase of ["response", "discard"] as const) {
    const board = snapshot(phase);
    board.board.players.A.melds = [
      { kind: "chi", tiles: [1, 2, 3] },
      { kind: "pon", tiles: [4, 4, 4] },
      { kind: "pon", tiles: [6, 6, 6] },
      { kind: "pon", tiles: [8, 8, 8] },
    ];
    expect(permissions(board, true)).toMatchObject({
      chi: false,
      pon: false,
      openKan: false,
      closedKan: false,
      addedKan: phase === "discard",
      kan: phase === "discard",
    });
  }
});

it("加槓に使うポンは副露全体の添字で指定し、別の牌や存在しないポンは指定できない", () => {
  const board = snapshot();
  if (board.board.status !== "ongoing") throw new Error("fixture");
  board.board.players = {
    ...board.board.players,
    A: {
      ...board.board.players.A,
      melds: [
        { kind: "pon", tiles: [2, 2, 2] },
        { kind: "closedKan", tiles: [4, 4, 4, 4] },
        { kind: "pon", tiles: [5, 5, 5] },
      ],
    },
  };
  const key = decisionKey(board);
  const menu = step(initialInteraction, board, { type: "action", key, action: "kan" });
  for (const ponId of ["1", "3", "02", "-1", ""]) {
    const next = step(menu.state, board, { type: "addedKan", key, ponId });
    expect(next.state.draft).toEqual(menu.state.draft);
    expect(next.effect).toBeUndefined();
  }
  let current = step(menu.state, board, { type: "addedKan", key, ponId: "2" });
  current = step(current.state, board, { type: "tile", key, id: "tile-0" });
  current = step(current.state, board, { type: "tile", key, id: "drawn" });
  expect(current.state.draft?.tileIds).toEqual(["drawn"]);
  expect(step(current.state, board, { type: "confirm", key }).effect).toEqual({
    action: { type: "addedKan", ponId: "2" },
    tileIds: ["drawn"],
  });
  board.board.players.A.riichi = "single";
  expect(step(menu.state, board, { type: "addedKan", key, ponId: "2" }).state.draft).toEqual(
    menu.state.draft,
  );
});

it("暗槓の選択中に牌を取消・再選択でき、局面更新や切断では選択を破棄する", () => {
  const board = snapshot();
  const key = decisionKey(board);
  let current = step(initialInteraction, board, { type: "action", key, action: "closedKan" });
  for (const id of ["tile-0", "tile-1", "tile-2", "tile-3", "drawn"])
    current = step(current.state, board, { type: "tile", key, id });
  expect(current.state.draft?.tileIds).toEqual(["tile-0", "tile-1", "tile-2", "tile-3"]);
  current = step(current.state, board, { type: "tile", key, id: "tile-2" });
  expect(step(current.state, board, { type: "confirm", key }).effect).toBeUndefined();
  current = step(current.state, board, { type: "tile", key, id: "drawn" });
  expect(current.state.draft?.tileIds).toEqual(["tile-0", "tile-1", "tile-3", "drawn"]);
  expect(step(current.state, board, { type: "sync" }, false).state.draft).toBeNull();
  const next = { ...board, version: 3, decision: { ...board.decision!, receiptId: 8 } };
  const stale = step(current.state, next, { type: "confirm", key });
  expect(stale.state.draft).toBeNull();
  expect(stale.effect).toBeUndefined();
});

it("槓の受付は本人の牌に依存せず、リーチ後の正当・不正な暗槓も同じ手順で選べる", () => {
  const boards = [snapshot(), snapshot()];
  for (const [index, board] of boards.entries()) {
    if (board.board.status !== "ongoing") throw new Error("fixture");
    board.board.players.A.riichi = "single";
    board.board.hand.concealed = Array.from(
      index === 0 ? "1113444566789" : "1112223335556",
      (rank, tile) => ({ rank: Number(rank) as Rank, id: `tile-${tile}` }),
    );
    board.board.hand.drawn = { rank: 1, id: "drawn" };
  }
  expect(permissions(boards[0], true)).toEqual(permissions(boards[1], true));
  const controls = (board: BoardSnapshot) =>
    renderToString(() => <Board snapshot={board} connected={true} onConfirm={() => {}} />).match(
      /<div class="board-actions">([\s\S]*?)<\/div>/,
    )?.[1];
  expect(controls(boards[0])).toEqual(controls(boards[1]));
  for (const board of boards) {
    const key = decisionKey(board);
    let current = step(initialInteraction, board, { type: "action", key, action: "kan" });
    current = step(current.state, board, { type: "action", key, action: "closedKan" });
    for (const id of ["tile-0", "tile-1", "tile-2", "drawn"])
      current = step(current.state, board, { type: "tile", key, id });
    expect(step(current.state, board, { type: "confirm", key }).effect).toEqual({
      action: { type: "closedKan" },
      tileIds: ["tile-0", "tile-1", "tile-2", "drawn"],
    });
  }
});

it("加槓への応答ではロンまたは見送りを受け付け、宣言牌と成立した各槓を表示する", () => {
  const board = snapshot("response");
  if (board.board.status !== "ongoing" || !board.decision) throw new Error("fixture");
  board.board.phase = { kind: "robKan", declarer: "B", rank: 5, ponId: "0" };
  board.board.wallRemaining = 0;
  board.decision.phase = "robKan";
  board.board.players = {
    ...board.board.players,
    B: {
      ...board.board.players.B,
      melds: [
        { kind: "pon", tiles: [5, 5, 5] },
        { kind: "openKan", tiles: [3, 3, 3, 3] },
        { kind: "closedKan", tiles: [4, 4, 4, 4] },
        { kind: "addedKan", tiles: [6, 6, 6, 6] },
      ],
    },
  };
  expect(permissions(board, true)).toMatchObject({
    ron: true,
    pass: true,
    draw: false,
    kan: false,
  });
  const key = decisionKey(board);
  const ron = step(initialInteraction, board, { type: "action", key, action: "ron" });
  expect(step(ron.state, board, { type: "confirm", key }).effect).toEqual({
    action: { type: "ron" },
    tileIds: [],
  });
  expect(step(initialInteraction, board, { type: "action", key, action: "pass" }).effect).toEqual({
    action: { type: "pass" },
    tileIds: [],
  });
  const html = renderToString(() => (
    <Board snapshot={board} connected={true} onConfirm={() => {}} />
  ));
  expect(html).toContain('aria-label="五索（ウーソー）、加槓宣言牌"');
  for (const name of ["大明槓", "暗槓", "加槓"]) {
    expect(html).toContain(`<span class="board-caption">${name}</span>`);
    const tiles = html.match(
      new RegExp(`<div class="board-meld" role="group" aria-label="${name}">([\\s\\S]*?)<\\/div>`),
    );
    expect(tiles?.[1].match(/role="img"/g)).toHaveLength(4);
  }
  expect(html).toContain("見送り");
  board.board.phase.declarer = "A";
  board.decision.seat = "B";
  const declarer = renderToString(() => (
    <Board snapshot={board} connected={true} onConfirm={() => {}} />
  ));
  expect(declarer.replace(/<!--.*?-->/g, "")).toContain("自分の加槓宣言牌");
  expect(permissions(board, true)).toMatchObject({ ron: false, pass: false, draw: false });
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

it("対局操作に時計・6宣言・山をまとめる", () => {
  const html = renderToString(() => (
    <Board snapshot={snapshot()} connected={true} onConfirm={() => {}} />
  )).replace(/<!--.*?-->/g, "");
  const controls = html.split('aria-label="対局操作"')[1]?.split("</section>")[0] ?? "";
  for (const text of [
    "通信により受付時刻とずれます",
    "リーチ",
    "ツモ",
    "ロン",
    "チー",
    "ポン",
    "カン",
    "山 8枚",
  ])
    expect(controls).toContain(text);
});

it("使用牌を選ぶ確認中も手牌を選択できる", () => {
  const board = snapshot();
  const initial = { ...initialInteraction };
  try {
    Object.assign(initialInteraction, {
      key: decisionKey(board),
      connected: true,
      draft: { action: "reach", tileIds: [] },
    });
    const html = renderToString(() => (
      <Board snapshot={board} connected={true} onConfirm={() => {}} />
    ));
    const hand = html.match(/<section[^>]*class="board-hand"[\s\S]*?<\/section>/)?.[0] ?? "";
    expect(html).toContain('aria-label="リーチの確認"');
    expect(hand.match(/<button/g)).toHaveLength(5);
    expect(hand).not.toMatch(/<button[^>]* disabled/);
  } finally {
    Object.assign(initialInteraction, initial);
  }
});

it("山の残り枚数と判断時計を示し、基本時間の後だけ考慮時間を減らす", () => {
  const view = snapshot("response");
  if (!view.decision) throw new Error("fixture");
  view.decision.openedAt = 1000;
  view.decision.deadline = 60500;
  view.reserveMs = { A: 39500, B: 32000 };
  const render = (now: number) => {
    vi.setSystemTime(now);
    return renderToString(() => (
      <Board snapshot={view} connected={true} onConfirm={() => {}} />
    )).replace(/<!--.*?-->/g, "");
  };
  vi.useFakeTimers();
  try {
    const start = render(7000);
    expect(start).toContain("山 8枚");
    expect(start).toContain("残り 約14秒");
    expect(start).toContain("考慮 40秒");
    expect(start).toContain("考慮 32秒");
    const overtime = render(28000);
    expect(overtime).toContain("残り 約0秒");
    expect(overtime).toContain("考慮 33秒");
    expect(render(61000)).toContain("考慮 0秒");
    expect(permissions(view, true).draw).toBe(true);
  } finally {
    vi.useRealTimers();
  }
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

it("槓に関係する役名と誤槓を精算画面に表示する", () => {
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
          yaku: ["rinshan", "sankantsu", "chinitsu"],
          han: 8,
          payment: 24_000,
          depositPoints: 0,
          shape: { kind: "standard", pair: 1, melds: [[2, 2, 2]], winning: "pair" },
        },
        delta: { A: 24_000, B: -24_000 },
      },
    },
  };
  const render = (board: BoardSnapshot) =>
    renderToString(() => <Board snapshot={board} connected={true} onConfirm={() => {}} />);
  for (const name of ["嶺上開花", "三槓子", "清一色"]) expect(render(win)).toContain(name);
  expect(render(win)).not.toContain("搶槓");
  if (win.board.status !== "win_settled") throw new Error("fixture");
  win.board.outcome.scoring = {
    kind: "yakuman",
    yakuman: ["suukantsu"],
    multiplier: 1,
    payment: 48_000,
    depositPoints: 0,
    shape: { kind: "standard", pair: 1, melds: [[2, 2, 2]], winning: "pair" },
  };
  expect(render(win)).toContain("四槓子");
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
        reason: "invalid_kan",
        payment: 32_000,
        delta: { A: 32_000, B: -32_000 },
      },
    },
  };
  expect(render(chombo)).toContain("誤槓");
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
