import { defaultInputSettings, type InputSettings } from "../input-settings";
import type { BoardSnapshot, ConfirmedInput } from "./protocol";

type DraftAction =
  | "discard"
  | "draw"
  | "reach"
  | "tsumo"
  | "ron"
  | "chi"
  | "pon"
  | "kan"
  | "openKan"
  | "closedKan"
  | "tenpai"
  | "noten"
  | "nextHand"
  | "offerDraw"
  | "acceptDraw";
export type Draft =
  | { action: DraftAction; tileIds: readonly string[] }
  | { action: "addedKan"; ponId: string; tileIds: readonly string[] };

const tileCounts: Record<Draft["action"], number> = {
  discard: 1,
  draw: 0,
  reach: 1,
  tsumo: 0,
  ron: 0,
  chi: 2,
  pon: 2,
  kan: 0,
  openKan: 3,
  closedKan: 4,
  addedKan: 1,
  tenpai: 0,
  noten: 0,
  nextHand: 0,
  offerDraw: 0,
  acceptDraw: 0,
};

export function selectionCount(action: Draft["action"]): number {
  return tileCounts[action];
}
export type Interaction = {
  key: string | null;
  receipt: string | null;
  connected: boolean;
  draft: Draft | null;
  sent: boolean;
  sentAction: ConfirmedInput["action"]["type"] | null;
  operationId: string | null;
};
export type Event =
  | { type: "sync" }
  | { type: "cancel"; key: string }
  | { type: "tile"; key: string; id: string }
  | {
      type: "action";
      key: string;
      action: Exclude<DraftAction, "discard"> | "pass";
    }
  | { type: "addedKan"; key: string; ponId: string }
  | { type: "confirm"; key: string };
export type Effect = {
  action: ConfirmedInput["action"];
  tileIds: readonly string[];
};

export const initialInteraction: Interaction = {
  key: null,
  receipt: null,
  connected: false,
  draft: null,
  sent: false,
  sentAction: null,
  operationId: null,
};

function receiptKey(snapshot: BoardSnapshot): string {
  return JSON.stringify([
    snapshot.matchId,
    snapshot.handId,
    snapshot.version,
    snapshot.decision?.receiptId,
    snapshot.decision?.phase,
    snapshot.decision?.seat,
    snapshot.board.seat,
  ]);
}

export function decisionKey(snapshot: BoardSnapshot): string {
  const decision = snapshot.decision;
  return JSON.stringify([
    receiptKey(snapshot),
    snapshot.board.status,
    decision?.phase === "declaration"
      ? [decision.submitted, snapshot.lastOperationId]
      : decision?.phase === "interval"
        ? [
            decision.submitted,
            decision.drawOfferedBy,
            decision.canOfferDraw,
            decision.canAcceptDraw,
            snapshot.lastOperationId,
          ]
        : null,
  ]);
}

export function permissions(snapshot: BoardSnapshot, connected: boolean) {
  const { board, decision } = snapshot;
  const ownDecision = connected && decision?.seat === board.seat;
  const phase = ownDecision && board.status === "ongoing" ? decision.phase : null;
  const player = board.players[board.seat];
  const declaration =
    ownDecision &&
    board.status === "draw_pending" &&
    decision.phase === "declaration" &&
    !decision.submitted;
  const interval =
    ownDecision &&
    (board.status === "draw_settled" ||
      board.status === "win_settled" ||
      board.status === "chombo") &&
    decision.phase === "interval" &&
    !decision.submitted;
  const kanCount = Object.values(board.players).reduce(
    (count, player) =>
      count +
      player.melds.filter(
        (meld) => meld.kind === "openKan" || meld.kind === "closedKan" || meld.kind === "addedKan",
      ).length,
    0,
  );
  const kanAvailable = board.wallRemaining > 0 && kanCount < 4;
  const canCall = phase === "response" && player.riichi === null && player.melds.length < 4;
  const openKan = canCall && kanAvailable;
  const kanAfterDraw = phase === "discard" && kanAvailable;
  const closedKan = kanAfterDraw && player.melds.length < 4;
  const addedKan =
    kanAfterDraw && player.riichi === null && player.melds.some((meld) => meld.kind === "pon");
  return {
    discard: phase === "discard" || phase === "afterCall",
    reach:
      phase === "discard" &&
      player.riichi === null &&
      player.melds.every((meld) => meld.kind === "closedKan") &&
      player.points >= 1_000 &&
      board.wallRemaining > 0,
    tsumo: phase === "discard",
    ron: phase === "response" || phase === "lastDiscard" || phase === "robKan",
    chi: canCall,
    pon: canCall,
    kan: openKan || closedKan || addedKan,
    openKan,
    closedKan,
    addedKan,
    draw: phase === "response",
    pass: phase === "lastDiscard" || phase === "robKan",
    tenpai: declaration,
    noten: declaration && player.riichi === null,
    nextHand: interval,
    offerDraw: interval && snapshot.mode === "deathmatch" && decision.canOfferDraw,
    acceptDraw: interval && snapshot.mode === "deathmatch" && decision.canAcceptDraw,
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
  settings: Omit<InputSettings, "holdMs"> = defaultInputSettings,
): { state: Interaction; effect?: Effect } {
  const key = decisionKey(snapshot);
  const receipt = receiptKey(snapshot);
  const changed = previous.key !== key;
  const decision = snapshot.decision;
  const resolvedOffer =
    previous.sent &&
    previous.sentAction === "offerDraw" &&
    decision?.phase === "interval" &&
    !decision.canOfferDraw &&
    ((previous.operationId !== null && previous.operationId === snapshot.lastOperationId) ||
      decision.drawOfferedBy !== snapshot.board.seat ||
      decision.submitted);
  const invalidatedAcceptance =
    previous.sent &&
    previous.sentAction === "acceptDraw" &&
    decision?.phase === "interval" &&
    !decision.submitted &&
    !decision.canAcceptDraw;
  const clearSent = previous.receipt !== receipt || resolvedOffer || invalidatedAcceptance;
  const state: Interaction = {
    key,
    receipt,
    connected,
    draft: changed || !connected || !previous.connected ? null : previous.draft,
    sent: clearSent ? false : previous.sent,
    sentAction: clearSent ? null : previous.sentAction,
    operationId: clearSent ? null : previous.operationId,
  };
  if (event.type === "sync" || event.key !== key || state.sent || !connected) return { state };
  const allowed = permissions(snapshot, connected);
  if (event.type === "cancel") return { state: { ...state, draft: null } };
  if (event.type === "action") {
    if (!allowed[event.action]) return { state };
    if (event.action === "draw" && settings.draw === 2 && state.draft?.action !== "draw") {
      return { state: { ...state, draft: { action: "draw", tileIds: [] } } };
    }
    if (
      event.action === "draw" ||
      event.action === "pass" ||
      (settings.declaration !== "dialog" &&
        (event.action === "tsumo" ||
          event.action === "ron" ||
          event.action === "tenpai" ||
          event.action === "noten"))
    ) {
      return {
        state: { ...state, draft: null, sent: true, sentAction: event.action },
        effect: { action: { type: event.action }, tileIds: [] },
      };
    }
    return { state: { ...state, draft: { action: event.action, tileIds: [] } } };
  }
  if (event.type === "addedKan") {
    const player = snapshot.board.players[snapshot.board.seat];
    if (
      !allowed.addedKan ||
      !player.melds.some((meld, index) => meld.kind === "pon" && String(index) === event.ponId)
    )
      return { state };
    return { state: { ...state, draft: { action: "addedKan", ponId: event.ponId, tileIds: [] } } };
  }
  if (event.type === "confirm") {
    const draft = state.draft;
    if (
      !draft ||
      draft.action === "discard" ||
      draft.action === "draw" ||
      draft.action === "kan" ||
      !allowed[draft.action]
    )
      return { state };
    if (draft.tileIds.length !== selectionCount(draft.action)) return { state };
    const action: Effect["action"] =
      draft.action === "addedKan"
        ? { type: "addedKan", ponId: draft.ponId }
        : { type: draft.action };
    return {
      state: { ...state, draft: null, sent: true, sentAction: action.type },
      effect: { action, tileIds: draft.tileIds },
    };
  }
  const board = snapshot.board;
  if (board.status !== "ongoing") return { state };
  const tiles = [...board.hand.concealed, ...(board.hand.drawn ? [board.hand.drawn] : [])];
  if (!tiles.some((tile) => tile.id === event.id)) return { state };
  const draft = state.draft;
  if (!draft || draft.action === "discard") {
    if (!allowed.discard || !discardAllowed(snapshot, event.id)) return { state };
    if (settings.discard === 1 || draft?.tileIds[0] === event.id) {
      return {
        state: { ...state, draft: null, sent: true, sentAction: "discard" },
        effect: { action: { type: "discard" }, tileIds: [event.id] },
      };
    }
    return { state: { ...state, draft: { action: "discard", tileIds: [event.id] } } };
  }
  const max = selectionCount(draft.action);
  if (max === 0 || !allowed[draft.action]) return { state };
  const selected = draft.tileIds.includes(event.id)
    ? draft.tileIds.filter((id) => id !== event.id)
    : max === 1
      ? [event.id]
      : draft.tileIds.length < max
        ? [...draft.tileIds, event.id]
        : draft.tileIds;
  return { state: { ...state, draft: { ...draft, tileIds: selected } } };
}
