import type { BoardSnapshot } from "./protocol";

export type Draft = {
  action: "discard" | "reach" | "tsumo" | "ron" | "chi" | "pon";
  tileIds: readonly string[];
};
export type Interaction = {
  key: string | null;
  connected: boolean;
  draft: Draft | null;
  sent: boolean;
};
export type Event =
  | { type: "sync" }
  | { type: "cancel"; key: string }
  | { type: "tile"; key: string; id: string }
  | {
      type: "action";
      key: string;
      action: "reach" | "tsumo" | "ron" | "chi" | "pon" | "draw" | "pass";
    }
  | { type: "confirm"; key: string };
export type Effect = {
  action: { type: Draft["action"] | "draw" | "pass" };
  tileIds: readonly string[];
};

export const initialInteraction: Interaction = {
  key: null,
  connected: false,
  draft: null,
  sent: false,
};

export function decisionKey(snapshot: BoardSnapshot): string {
  return JSON.stringify([
    snapshot.matchId,
    snapshot.handId,
    snapshot.version,
    snapshot.decision?.receiptId,
    snapshot.board.seat,
  ]);
}

export function permissions(snapshot: BoardSnapshot, connected: boolean) {
  const { board, decision } = snapshot;
  const active = connected && board.status === "ongoing" && decision?.seat === board.seat;
  const phase = active ? decision.phase : null;
  const player = board.players[board.seat];
  return {
    discard: phase === "discard" || phase === "afterCall",
    reach:
      phase === "discard" &&
      player.riichi === null &&
      player.melds.length === 0 &&
      player.points >= 1_000 &&
      board.wallRemaining > 0,
    tsumo: phase === "discard",
    ron: phase === "response" || phase === "lastDiscard",
    chi: phase === "response" && player.riichi === null,
    pon: phase === "response" && player.riichi === null,
    draw: phase === "response",
    pass: phase === "lastDiscard",
  };
}

export function discardAllowed(snapshot: BoardSnapshot, id: string) {
  const { board, decision } = snapshot;
  if (board.status !== "ongoing") return false;
  const tile = [...board.hand.concealed, ...(board.hand.drawn ? [board.hand.drawn] : [])].find(
    (item) => item.id === id,
  );
  if (!tile) return false;
  const player = board.players[board.seat];
  if (player.riichi !== null && tile.id !== board.hand.drawn?.id) return false;
  if (decision?.phase !== "afterCall") return true;
  const opponent = board.players[board.seat === "A" ? "B" : "A"];
  const called = opponent.river.at(-1);
  const meld = player.melds.at(-1);
  if (!called?.claimed || !meld) return false;
  if (tile.rank === called.rank) return false;
  if (meld.kind !== "chi") return true;
  const low = Math.min(...meld.tiles);
  const high = Math.max(...meld.tiles);
  const opposite = called.rank === low ? high + 1 : called.rank === high ? low - 1 : null;
  return tile.rank !== opposite;
}

export function transition(
  previous: Interaction,
  event: Event,
  snapshot: BoardSnapshot,
  connected: boolean,
): { state: Interaction; effect?: Effect } {
  const key = decisionKey(snapshot);
  const changed = previous.key !== key;
  const state: Interaction = {
    key,
    connected,
    draft: changed || !connected || !previous.connected ? null : previous.draft,
    sent: changed ? false : previous.sent,
  };
  if (event.type === "sync" || event.key !== key || state.sent || !connected) return { state };
  const allowed = permissions(snapshot, connected);
  if (event.type === "cancel") return { state: { ...state, draft: null } };
  if (event.type === "action") {
    if (!allowed[event.action]) return { state };
    if (event.action === "draw" || event.action === "pass") {
      return {
        state: { ...state, draft: null, sent: true },
        effect: { action: { type: event.action }, tileIds: [] },
      };
    }
    return { state: { ...state, draft: { action: event.action, tileIds: [] } } };
  }
  if (event.type === "confirm") {
    const draft = state.draft;
    if (!draft || draft.action === "discard" || !allowed[draft.action]) return { state };
    const count =
      draft.action === "reach" ? 1 : draft.action === "chi" || draft.action === "pon" ? 2 : 0;
    if (draft.tileIds.length !== count) return { state };
    return {
      state: { ...state, draft: null, sent: true },
      effect: { action: { type: draft.action }, tileIds: draft.tileIds },
    };
  }
  const board = snapshot.board;
  if (board.status !== "ongoing") return { state };
  const tiles = [...board.hand.concealed, ...(board.hand.drawn ? [board.hand.drawn] : [])];
  if (!tiles.some((tile) => tile.id === event.id)) return { state };
  const draft = state.draft;
  if (!draft || draft.action === "discard") {
    if (!allowed.discard || !discardAllowed(snapshot, event.id)) return { state };
    if (draft?.tileIds[0] === event.id) {
      return {
        state: { ...state, draft: null, sent: true },
        effect: { action: { type: "discard" }, tileIds: [event.id] },
      };
    }
    return { state: { ...state, draft: { action: "discard", tileIds: [event.id] } } };
  }
  if (draft.action !== "reach" && draft.action !== "chi" && draft.action !== "pon")
    return { state };
  const max = draft.action === "reach" ? 1 : 2;
  const selected = draft.tileIds.includes(event.id)
    ? draft.tileIds.filter((id) => id !== event.id)
    : max === 1
      ? [event.id]
      : draft.tileIds.length < max
        ? [...draft.tileIds, event.id]
        : draft.tileIds;
  return { state: { ...state, draft: { ...draft, tileIds: selected } } };
}
