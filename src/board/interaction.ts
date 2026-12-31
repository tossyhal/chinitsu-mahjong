import { defaultInputSettings, type InputSettings } from "../input-settings";
import { discardAllowed, permissions, sharedActionResolved } from "./permissions";
import type { BoardSnapshot, ConfirmedInput } from "./protocol";

export { discardAllowed, permissions } from "./permissions";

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

export function sendConfirmation(options: {
  confirm: () => unknown;
  operationId: string;
  setState: (update: (state: Interaction) => Interaction) => void;
  setError: (error: string) => void;
}) {
  let result: unknown;
  try {
    result = options.confirm();
  } catch {
    options.setError("操作の送信結果を確認できません。接続と受付状況を確認してください。");
    return;
  }
  if (result !== false) return;
  let refused = false;
  options.setState((state) => {
    if (!state.sent || state.operationId !== options.operationId) return state;
    refused = true;
    return { ...state, sent: false, sentAction: null, operationId: null };
  });
  if (refused) options.setError("操作を送信できませんでした。接続と受付状況を確認してください。");
}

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
  const clearSent =
    previous.receipt !== receipt ||
    (previous.sent &&
      sharedActionResolved(
        snapshot,
        previous.sentAction,
        previous.operationId !== null && previous.operationId === snapshot.lastOperationId,
      ));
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
