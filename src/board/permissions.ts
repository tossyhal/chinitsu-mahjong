import type { BoardSnapshot, ConfirmedInput } from "./protocol";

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

export function sharedActionResolved(
  snapshot: BoardSnapshot,
  action: ConfirmedInput["action"]["type"] | null,
  acknowledged: boolean,
) {
  const decision = snapshot.decision;
  if (decision?.phase !== "interval") return false;
  return (
    (action === "offerDraw" &&
      !decision.canOfferDraw &&
      (acknowledged || decision.drawOfferedBy !== snapshot.board.seat || decision.submitted)) ||
    (action === "acceptDraw" && !decision.submitted && !decision.canAcceptDraw)
  );
}
