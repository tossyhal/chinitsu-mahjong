import type { ReplayAction, RoundState } from "../../engine-wasm/src/bridge.ts";
import type { Decision, Seat } from "./deadlines.ts";
import type { AcceptedReceipt, AllowedAction } from "./receipts.ts";

export type RoundDecision = {
  phase: "response" | "discard" | "afterCall" | "lastDiscard" | "robKan";
  seat: Seat;
  allowedActions: readonly AllowedAction[];
  ownedTileIds: readonly string[];
};

function checkTileIds(tileIds: readonly string[]): void {
  if (
    !Array.isArray(tileIds) ||
    tileIds.length !== 36 ||
    Array.from(tileIds).some((id) => typeof id !== "string" || !/^[0-9a-f]{32}$/i.test(id)) ||
    new Set(tileIds.map((id) => id.toLowerCase())).size !== 36
  ) {
    throw new Error("Invalid tile ID mapping");
  }
}

function publicTile(tileIds: readonly string[], tile: number): string {
  if (!Number.isInteger(tile) || tile < 0 || tile >= 36)
    throw new Error("Invalid internal tile ID");
  return tileIds[tile];
}

/** 戻り値は卓内の判断用データ。席別の通信データとしてそのまま送らない。 */
export function roundDecision(state: RoundState, tileIds: readonly string[]): RoundDecision | null {
  if (state.status !== "ongoing") return null;
  checkTileIds(tileIds);
  if (!state.inventory_valid) throw new Error("Invalid round inventory");

  const phase = state.phase;
  const position =
    phase.kind === "discard"
      ? phase.seat
      : 1 - (phase.kind === "rob_kan" ? phase.declarer : phase.discarder);
  if (position !== 0 && position !== 1) throw new Error("Invalid round seat");
  const seat = position === 0 ? "A" : "B";
  const player = state.players[position];
  const owned = [...player.concealed, ...(player.drawn === null ? [] : [player.drawn])];
  const ownedTileIds = owned.map((tile) => publicTile(tileIds, tile));

  if (phase.kind === "rob_kan") {
    return {
      phase: "robKan",
      seat,
      allowedActions: [{ type: "ron" }, { type: "pass" }],
      ownedTileIds,
    };
  }
  const kanCount = state.players.reduce(
    (total, p) => total + p.melds.filter((meld) => meld.tiles.length === 4).length,
    0,
  );
  const canKan = state.wall_remaining > 0 && kanCount < 4;
  if (phase.kind === "response") {
    if (state.wall_remaining === 0) {
      return {
        phase: "lastDiscard",
        seat,
        allowedActions: [{ type: "ron" }, { type: "pass" }],
        ownedTileIds,
      };
    }
    const allowedActions: AllowedAction[] = [{ type: "ron" }, { type: "draw" }];
    if (player.riichi === null && player.melds.length < 4) {
      allowedActions.push({ type: "chi" }, { type: "pon" });
      if (canKan) allowedActions.push({ type: "openKan" });
    }
    return { phase: "response", seat, allowedActions, ownedTileIds };
  }

  if (
    phase.forbidden.length !== 9 ||
    Array.from(phase.forbidden).some((value) => typeof value !== "boolean")
  ) {
    throw new Error("Invalid discard restrictions");
  }
  const candidates = owned.filter(
    (tile) =>
      !phase.forbidden[Math.floor(tile / 4)] && (player.riichi === null || tile === player.drawn),
  );
  if (candidates.length === 0) throw new Error("No permitted discard");
  const allowedActions: AllowedAction[] = [
    { type: "discard", tileIds: candidates.map((tile) => publicTile(tileIds, tile)) },
  ];
  if (player.drawn === null) return { phase: "afterCall", seat, allowedActions, ownedTileIds };
  if (
    player.riichi === null &&
    player.melds.every((meld) => meld.kind === "closed_kan") &&
    state.points[position] >= 1_000 &&
    state.wall_remaining > 0
  ) {
    allowedActions.push({ type: "reach" });
  }
  if (canKan) {
    if (player.melds.length < 4) allowedActions.push({ type: "closedKan" });
    if (player.riichi === null) {
      for (const [i, meld] of player.melds.entries()) {
        if (meld.kind === "pon") allowedActions.push({ type: "addedKan", ponId: String(i) });
      }
    }
  }
  allowedActions.push({ type: "tsumo" });
  return { phase: "discard", seat, allowedActions, ownedTileIds };
}

function position(seat: Seat): 0 | 1 {
  if (seat === "A") return 0;
  if (seat === "B") return 1;
  throw new Error("Invalid receipt seat");
}

/** 受理済み記録だけを変換する。変換失敗は不正宣言ではなく卓の処理失敗。 */
export function toReplayAction(receipt: AcceptedReceipt, tileIds: readonly string[]): ReplayAction {
  checkTileIds(tileIds);
  const seat = position(receipt.seat);
  if (!Array.isArray(receipt.tileIds) || new Set(receipt.tileIds).size !== receipt.tileIds.length) {
    throw new Error("Invalid receipt tiles");
  }
  const selected = Array.from(receipt.tileIds, (id) => {
    const tile = tileIds.indexOf(id);
    if (tile === -1) throw new Error("Unknown receipt tile");
    return tile;
  });
  const action = receipt.action.type;
  switch (action) {
    case "draw":
    case "pass":
    case "tsumo":
    case "ron":
      if (selected.length !== 0) throw new Error("Invalid receipt tile count");
      return { seat, kind: action === "draw" ? "pass" : action };
    case "discard":
    case "reach":
      if (selected.length !== 1) throw new Error("Invalid receipt tile count");
      return { seat, kind: action === "reach" ? "riichi" : "discard", tile: selected[0] };
    case "chi":
    case "pon":
      if (selected.length !== 2) throw new Error("Invalid receipt tile count");
      return { seat, kind: action, tiles: [selected[0], selected[1]] };
    case "openKan":
      if (selected.length !== 3) throw new Error("Invalid receipt tile count");
      return { seat, kind: "open_kan", tiles: [selected[0], selected[1], selected[2]] };
    case "closedKan":
      if (selected.length !== 4) throw new Error("Invalid receipt tile count");
      return {
        seat,
        kind: "closed_kan",
        tiles: [selected[0], selected[1], selected[2], selected[3]],
      };
    case "addedKan":
      if (selected.length !== 1 || !/^[0-3]$/.test(receipt.action.ponId))
        throw new Error("Invalid added kan");
      return { seat, kind: "added_kan", tile: selected[0], pon: Number(receipt.action.ponId) };
    default:
      throw new Error("Unsupported receipt action");
  }
}

/** 鳴き後は実牌ごとに一様抽選し結果を保存する。抽選と保存、局ID・局面版の照合は卓の責務。 */
export function timeoutAction(
  state: RoundState,
  tileIds: readonly string[],
  expired: Decision,
  chooseTile: (candidates: readonly string[]) => string,
): ReplayAction {
  const decision = roundDecision(state, tileIds);
  if (
    !decision ||
    expired.phase !== decision.phase ||
    expired.pending.length !== 1 ||
    expired.pending[0] !== decision.seat
  ) {
    throw new Error("Expired decision does not match round");
  }
  const seat = position(decision.seat);
  if (
    decision.phase === "response" ||
    decision.phase === "lastDiscard" ||
    decision.phase === "robKan"
  ) {
    return { seat, kind: "pass" };
  }
  const allowed = decision.allowedActions.find((action) => action.type === "discard");
  if (!allowed || allowed.type !== "discard") throw new Error("Missing discard permission");
  let selected: string;
  if (decision.phase === "afterCall") {
    selected = chooseTile([...allowed.tileIds]);
  } else {
    const drawn = state.players[seat].drawn;
    if (drawn === null) throw new Error("Missing drawn tile");
    selected = publicTile(tileIds, drawn);
  }
  if (!allowed.tileIds.includes(selected)) throw new Error("Invalid automatic discard");
  return { seat, kind: "discard", tile: tileIds.indexOf(selected) };
}
