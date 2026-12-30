import type { BoardSnapshot, Seat } from "./protocol";

export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function integer(value: unknown, min = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

function id(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function seat(value: unknown): value is Seat {
  return value === "A" || value === "B";
}

function rank(value: unknown): boolean {
  return integer(value, 1) && value <= 9;
}

function list(value: unknown, check: (item: unknown) => boolean): boolean {
  return Array.isArray(value) && value.every(check);
}

function pair(value: unknown, check: (item: unknown) => boolean): boolean {
  return object(value) && check(value.A) && check(value.B);
}

function tile(value: unknown): boolean {
  return object(value) && rank(value.rank) && id(value.id);
}

function player(value: unknown): boolean {
  return (
    object(value) &&
    integer(value.points, Number.MIN_SAFE_INTEGER) &&
    integer(value.handCount) &&
    (value.riichi === null || value.riichi === "single" || value.riichi === "double") &&
    list(
      value.river,
      (item) => object(item) && rank(item.rank) && typeof item.claimed === "boolean",
    ) &&
    list(
      value.melds,
      (item) =>
        object(item) &&
        Array.isArray(item.tiles) &&
        (((item.kind === "chi" || item.kind === "pon") && item.tiles.length === 3) ||
          ((item.kind === "openKan" || item.kind === "closedKan" || item.kind === "addedKan") &&
            item.tiles.length === 4)) &&
        list(item.tiles, rank),
    )
  );
}

function scoring(value: unknown): boolean {
  if (!object(value) || !integer(value.payment) || !integer(value.depositPoints)) return false;
  const shape = value.shape;
  if (!object(shape)) return false;
  if (shape.kind === "seven_pairs") {
    if (!list(shape.pairs, rank) || !integer(shape.winningPair)) return false;
  } else if (shape.kind === "standard") {
    if (
      !rank(shape.pair) ||
      !list(shape.melds, (meld) => Array.isArray(meld) && meld.length === 3 && list(meld, rank)) ||
      !(shape.winning === "pair" || integer(shape.winning))
    )
      return false;
  } else return false;
  return (
    (value.kind === "normal" && list(value.yaku, id) && integer(value.han)) ||
    (value.kind === "yakuman" && list(value.yakuman, id) && integer(value.multiplier, 1))
  );
}

function board(value: unknown): boolean {
  if (
    !object(value) ||
    !seat(value.seat) ||
    !seat(value.dealer) ||
    !integer(value.honba) ||
    !integer(value.deposits) ||
    !integer(value.wallRemaining) ||
    !pair(value.players, player)
  )
    return false;
  if (value.status === "ongoing" || value.status === "draw_pending") {
    if (
      !object(value.hand) ||
      !list(value.hand.concealed, tile) ||
      !(value.hand.drawn === null || tile(value.hand.drawn))
    )
      return false;
    if (value.status === "draw_pending") return !("hands" in value || "outcome" in value);
    const phase = value.phase;
    return (
      object(phase) &&
      ((phase.kind === "discard" && seat(phase.seat)) ||
        (phase.kind === "response" &&
          seat(phase.discarder) &&
          rank(phase.rank) &&
          typeof phase.riichiPending === "boolean") ||
        (phase.kind === "robKan" && seat(phase.declarer) && rank(phase.rank) && id(phase.ponId)))
    );
  }
  if (
    value.status !== "win_settled" &&
    value.status !== "chombo" &&
    value.status !== "draw_settled"
  )
    return false;
  if (!pair(value.hands, (hand) => list(hand, rank)) || !object(value.outcome)) return false;
  const outcome = value.outcome;
  if (!pair(outcome.delta, (points) => integer(points, Number.MIN_SAFE_INTEGER))) return false;
  if (value.status === "draw_settled") {
    const declared = outcome.declared;
    return (
      !("hand" in value) &&
      outcome.kind === "draw" &&
      pair(declared, (answer) => typeof answer === "boolean") &&
      object(declared) &&
      Array.isArray(outcome.offenders) &&
      outcome.offenders.length <= 2 &&
      outcome.offenders.every(
        (offender: unknown) => seat(offender) && declared[offender] === true,
      ) &&
      new Set(outcome.offenders).size === outcome.offenders.length
    );
  }
  if (value.status === "win_settled") {
    return (
      outcome.kind === "win" &&
      seat(outcome.winner) &&
      (outcome.method === "ron" || outcome.method === "tsumo") &&
      rank(outcome.rank) &&
      scoring(outcome.scoring)
    );
  }
  return (
    outcome.kind === "chombo" &&
    seat(outcome.offender) &&
    (outcome.reason === "invalid_tsumo" ||
      outcome.reason === "invalid_ron" ||
      outcome.reason === "noten_riichi" ||
      outcome.reason === "invalid_call" ||
      outcome.reason === "invalid_kan") &&
    integer(outcome.payment)
  );
}

export function snapshot(value: unknown): value is BoardSnapshot {
  if (
    !object(value) ||
    !id(value.matchId) ||
    !id(value.handId) ||
    !integer(value.version) ||
    !(
      (value.mode === undefined && value.handNumber === undefined) ||
      ((value.mode === "deathmatch" || value.mode === "east" || value.mode === "half") &&
        integer(value.handNumber, 1))
    ) ||
    !board(value.board) ||
    (object(value.board) && value.board.status === "draw_settled" && value.mode === undefined) ||
    !pair(value.reserveMs, (ms) => integer(ms)) ||
    !(value.lastOperationId === null || id(value.lastOperationId))
  )
    return false;
  const decision = value.decision;
  if (decision === null) return true;
  if (
    !object(decision) ||
    !integer(decision.receiptId, 1) ||
    !integer(decision.openedAt) ||
    !integer(decision.deadline) ||
    decision.deadline < decision.openedAt ||
    !seat(decision.seat)
  )
    return false;
  if (decision.phase === "declaration" || decision.phase === "interval") {
    if (
      value.mode === undefined ||
      !object(value.board) ||
      decision.seat !== value.board.seat ||
      typeof decision.submitted !== "boolean"
    )
      return false;
    const common = ["receiptId", "openedAt", "deadline", "phase", "seat", "submitted"];
    if (decision.phase === "declaration") {
      return (
        value.board.status === "draw_pending" &&
        Object.keys(decision).every((key) => common.includes(key))
      );
    }
    return (
      (value.board.status === "win_settled" ||
        value.board.status === "chombo" ||
        value.board.status === "draw_settled") &&
      Object.keys(decision).every((key) =>
        [...common, "drawOfferedBy", "canOfferDraw", "canAcceptDraw"].includes(key),
      ) &&
      (decision.drawOfferedBy === null || seat(decision.drawOfferedBy)) &&
      typeof decision.canOfferDraw === "boolean" &&
      typeof decision.canAcceptDraw === "boolean" &&
      (!decision.submitted || (!decision.canOfferDraw && !decision.canAcceptDraw)) &&
      (!decision.canOfferDraw ||
        (value.mode === "deathmatch" && decision.drawOfferedBy === null)) &&
      (!decision.canAcceptDraw ||
        (value.mode === "deathmatch" &&
          seat(decision.drawOfferedBy) &&
          decision.drawOfferedBy !== decision.seat))
    );
  }
  return (
    object(value.board) &&
    value.board.status === "ongoing" &&
    (decision.phase === "response" ||
      decision.phase === "discard" ||
      decision.phase === "afterCall" ||
      decision.phase === "lastDiscard" ||
      decision.phase === "robKan")
  );
}
