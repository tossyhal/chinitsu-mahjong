import { permissions } from "./interaction";
import type { BoardSnapshot, ConfirmedInput, Seat, SurrenderInput } from "./protocol";

export type BoardSocket = {
  readonly readyState: number;
  send(data: string): void;
  addEventListener(type: "message" | "close", listener: EventListener): void;
  removeEventListener(type: "message" | "close", listener: EventListener): void;
};

export type BoardChannelState = Readonly<{
  snapshot: BoardSnapshot | null;
  connection:
    | "disconnected"
    | "connecting"
    | "connected"
    | "held"
    | "replaced"
    | "rejected"
    | "disposed";
  generation: number | null;
}>;

type DecisionKey = {
  matchId: string;
  handId: string;
  version: number;
  receiptId: number;
  seat: Seat;
  phase: NonNullable<BoardSnapshot["decision"]>["phase"];
};
type Pending = DecisionKey & {
  operationId: string;
  action: ConfirmedInput["action"]["type"];
  payload: string;
  retried: boolean;
};
type Session = {
  socket: BoardSocket;
  generation: number | null;
  failed: boolean;
  message: EventListener;
  close: EventListener;
};

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function integer(value: unknown, min = 0): value is number {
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

function snapshot(value: unknown): value is BoardSnapshot {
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

function matches(key: DecisionKey, view: BoardSnapshot): boolean {
  return (
    key.matchId === view.matchId &&
    key.handId === view.handId &&
    key.version === view.version &&
    key.seat === view.board.seat &&
    view.decision?.seat === key.seat &&
    view.decision.phase === key.phase &&
    view.decision.receiptId === key.receiptId
  );
}

function allowedSharedAction(
  view: BoardSnapshot,
  action: ConfirmedInput["action"]["type"],
): boolean {
  const phase = view.decision?.phase;
  if (phase !== "declaration" && phase !== "interval")
    return !["tenpai", "noten", "nextHand", "offerDraw", "acceptDraw"].includes(action);
  const allowed = permissions(view, true);
  return (
    (action === "tenpai" && allowed.tenpai) ||
    (action === "noten" && allowed.noten) ||
    (action === "nextHand" && allowed.nextHand) ||
    (action === "offerDraw" && allowed.offerDraw) ||
    (action === "acceptDraw" && allowed.acceptDraw)
  );
}

function sharedReceipt(view: BoardSnapshot): string | null {
  const decision = view.decision;
  if (decision?.phase !== "declaration" && decision?.phase !== "interval") return null;
  return JSON.stringify([
    view.matchId,
    view.handId,
    view.version,
    decision.receiptId,
    decision.phase,
    decision.seat,
  ]);
}

export function createBoardChannel(onState: (state: BoardChannelState) => void) {
  let state: BoardChannelState = { snapshot: null, connection: "disconnected", generation: null };
  let session: Session | null = null;
  let pending: Pending | null = null;
  let attempted: DecisionKey | null = null;
  let surrendered: SurrenderInput | null = null;
  let refused = false;
  // 受付IDは対戦内で増加する。無制限のデスマッチでも過去の局IDは保持しない。
  let latestReceipt = 0;
  let sharedKey: string | null = null;
  let closedShared = new Set<string>();
  let seenOperations = new Set<string>();
  let offerCleared = false;
  let acceptWithdrawn = false;

  function notify(next: BoardChannelState) {
    state = next;
    onState(state);
  }

  function detach() {
    if (!session) return;
    session.socket.removeEventListener("message", session.message);
    session.socket.removeEventListener("close", session.close);
    session = null;
  }

  function disconnect(connection: BoardChannelState["connection"]) {
    detach();
    notify({ ...state, connection });
  }

  function send(current: Session, payload: string) {
    try {
      if (current.socket.readyState !== 1) throw new Error("Socket is not open");
      current.socket.send(payload);
    } catch {
      if (session === current) {
        current.failed = true;
        notify({ ...state, connection: "disconnected" });
      }
    }
  }

  function receive(current: Session, event: Event) {
    if (session !== current) return;
    const data: unknown = (event as MessageEvent).data;
    if (typeof data !== "string") return;
    let message: unknown;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (!object(message)) return;
    if (message.type === "replaced") {
      pending = null;
      attempted = null;
      disconnect("replaced");
      return;
    }
    if (message.type === "rejected") {
      surrendered = null;
      pending = null;
      attempted = null;
      if (current.generation === null) {
        refused = true;
        disconnect("rejected");
      } else {
        notify({ ...state, connection: "rejected" });
      }
      return;
    }
    if (message.type === "held") {
      if (pending) pending.retried = true;
      notify({ ...state, connection: "held" });
      return;
    }
    if (
      current.failed ||
      message.type !== "snapshot" ||
      !integer(message.generation) ||
      !snapshot(message.snapshot)
    )
      return;
    const first = current.generation === null;
    if (
      (first && state.generation !== null && message.generation <= state.generation) ||
      (!first && message.generation !== current.generation)
    )
      return;
    const previous = state.snapshot;
    const next = message.snapshot;
    if (
      previous &&
      previous.matchId === next.matchId &&
      previous.handId === next.handId &&
      next.version < previous.version
    )
      return;
    if (
      previous &&
      previous.matchId === next.matchId &&
      previous.handId !== next.handId &&
      previous.mode !== undefined &&
      next.decision &&
      next.decision.receiptId <= latestReceipt
    )
      return;
    if (pending && matches(pending, next) && next.lastOperationId === pending.operationId) {
      const decision = next.decision;
      if (
        (decision?.phase === "declaration" && !decision.submitted) ||
        (decision?.phase === "interval" &&
          (pending.action === "offerDraw" ? decision.canOfferDraw : !decision.submitted))
      )
        return;
    }
    const nextSharedKey = sharedReceipt(next);
    if (
      previous &&
      (previous.matchId !== next.matchId ||
        previous.handId !== next.handId ||
        previous.version !== next.version)
    )
      closedShared = new Set();
    if (nextSharedKey !== sharedKey && nextSharedKey !== null && closedShared.has(nextSharedKey))
      return;
    if (sharedKey !== null && nextSharedKey !== sharedKey) closedShared.add(sharedKey);
    if (previous && nextSharedKey !== null && nextSharedKey === sharedKey) {
      const before = previous.decision;
      const after = next.decision;
      if (
        before &&
        after &&
        (before.phase === "declaration" || before.phase === "interval") &&
        (after.phase === "declaration" || after.phase === "interval")
      ) {
        if (
          before.openedAt !== after.openedAt ||
          before.deadline !== after.deadline ||
          previous.mode !== next.mode ||
          previous.handNumber !== next.handNumber ||
          previous.reserveMs.A !== next.reserveMs.A ||
          previous.reserveMs.B !== next.reserveMs.B ||
          (before.submitted && !after.submitted) ||
          (previous.lastOperationId !== next.lastOperationId &&
            (next.lastOperationId === null || seenOperations.has(next.lastOperationId)))
        )
          return;
        if (before.phase === "interval" && after.phase === "interval") {
          if (
            (!before.canOfferDraw && after.canOfferDraw) ||
            (acceptWithdrawn && after.canAcceptDraw) ||
            (offerCleared && after.drawOfferedBy !== null) ||
            (before.drawOfferedBy !== null &&
              after.drawOfferedBy !== null &&
              before.drawOfferedBy !== after.drawOfferedBy)
          )
            return;
          if (before.canAcceptDraw && !after.canAcceptDraw) acceptWithdrawn = true;
          if (before.drawOfferedBy !== null && after.drawOfferedBy === null) offerCleared = true;
        }
      }
    } else {
      sharedKey = nextSharedKey;
      seenOperations = new Set();
      offerCleared = false;
      acceptWithdrawn = false;
    }
    if (next.lastOperationId !== null && nextSharedKey !== null)
      seenOperations.add(next.lastOperationId);
    if (previous?.matchId !== next.matchId) latestReceipt = 0;
    if (next.decision) latestReceipt = Math.max(latestReceipt, next.decision.receiptId);
    current.generation = message.generation;
    if (
      surrendered &&
      (surrendered.matchId !== next.matchId ||
        surrendered.handId !== next.handId ||
        surrendered.version !== next.version)
    )
      surrendered = null;
    if (attempted && !matches(attempted, next)) attempted = null;
    if (pending) {
      const acknowledged = next.lastOperationId === pending.operationId;
      const decision = next.decision;
      const resolvedOffer =
        pending.action === "offerDraw" &&
        decision?.phase === "interval" &&
        !decision.canOfferDraw &&
        (acknowledged || decision.drawOfferedBy !== next.board.seat || decision.submitted);
      const invalidatedAcceptance =
        pending.action === "acceptDraw" &&
        decision?.phase === "interval" &&
        !decision.submitted &&
        !decision.canAcceptDraw;
      if (resolvedOffer || invalidatedAcceptance) attempted = null;
      if (
        acknowledged ||
        !matches(pending, next) ||
        resolvedOffer ||
        invalidatedAcceptance ||
        (pending.action !== "offerDraw" && !allowedSharedAction(next, pending.action))
      )
        pending = null;
    }
    const retry = first ? pending : null;
    notify({ snapshot: next, connection: "connected", generation: message.generation });
    if (
      retry &&
      session === current &&
      state.connection === "connected" &&
      pending === retry &&
      !retry.retried
    ) {
      retry.retried = true;
      send(current, retry.payload);
    }
  }

  return {
    get state(): BoardChannelState {
      return state;
    },
    attach(socket: BoardSocket) {
      if (state.connection === "disposed" || state.connection === "replaced" || refused) return;
      if (session?.socket === socket) return;
      detach();
      surrendered = null;
      if (socket.readyState !== 0 && socket.readyState !== 1) {
        notify({ ...state, connection: "disconnected" });
        return;
      }
      const current: Session = {
        socket,
        generation: null,
        failed: false,
        message: (event) => receive(current, event),
        close: (event) => {
          if (session !== current) return;
          const replaced = (event as CloseEvent).code === 4001;
          if (replaced) {
            pending = null;
            attempted = null;
          }
          disconnect(
            replaced
              ? "replaced"
              : state.connection === "held" || state.connection === "rejected"
                ? state.connection
                : "disconnected",
          );
        },
      };
      session = current;
      socket.addEventListener("message", current.message);
      socket.addEventListener("close", current.close);
      notify({ ...state, connection: "connecting" });
    },
    confirm(input: ConfirmedInput): boolean {
      const current = session;
      const view = state.snapshot;
      if (state.connection !== "connected" || !current || !view?.decision || pending || surrendered)
        return false;
      const key = {
        matchId: input.matchId,
        handId: input.handId,
        version: input.version,
        receiptId: input.receiptId,
        seat: view.board.seat,
        phase: view.decision.phase,
      };
      if (
        !matches(key, view) ||
        (attempted && matches(attempted, view)) ||
        !allowedSharedAction(view, input.action.type) ||
        ((view.decision?.phase === "declaration" || view.decision?.phase === "interval") &&
          input.tileIds.length !== 0)
      )
        return false;
      const payload = JSON.stringify(input);
      pending = {
        ...key,
        operationId: input.operationId,
        action: input.action.type,
        payload,
        retried: false,
      };
      attempted = key;
      send(current, payload);
      return true;
    },
    surrender(input: SurrenderInput): boolean {
      const current = session;
      const view = state.snapshot;
      if (
        state.connection !== "connected" ||
        !current ||
        current.socket.readyState !== 1 ||
        !view ||
        surrendered ||
        input.matchId !== view.matchId ||
        input.handId !== view.handId ||
        input.version !== view.version
      )
        return false;
      pending = null;
      surrendered = { ...input };
      send(
        current,
        JSON.stringify({
          type: "surrender",
          matchId: input.matchId,
          handId: input.handId,
          version: input.version,
        }),
      );
      return true;
    },
    clearPending() {
      pending = null;
    },
    dispose() {
      if (state.connection === "disposed") return;
      detach();
      pending = null;
      attempted = null;
      surrendered = null;
      closedShared.clear();
      seenOperations.clear();
      notify({ snapshot: null, connection: "disposed", generation: null });
    },
  };
}
