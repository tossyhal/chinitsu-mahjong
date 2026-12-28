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
};
type Pending = DecisionKey & { operationId: string; payload: string; retried: boolean };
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
    if (value.status === "draw_pending") return true;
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
  if (value.status !== "win_settled" && value.status !== "chombo") return false;
  if (!pair(value.hands, (hand) => list(hand, rank)) || !object(value.outcome)) return false;
  const outcome = value.outcome;
  if (!pair(outcome.delta, (points) => integer(points, Number.MIN_SAFE_INTEGER))) return false;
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
    !board(value.board) ||
    !pair(value.reserveMs, (ms) => integer(ms)) ||
    !(value.lastOperationId === null || id(value.lastOperationId))
  )
    return false;
  const decision = value.decision;
  return (
    decision === null ||
    (object(decision) &&
      integer(decision.receiptId, 1) &&
      integer(decision.openedAt) &&
      integer(decision.deadline) &&
      decision.deadline >= decision.openedAt &&
      seat(decision.seat) &&
      (decision.phase === "response" ||
        decision.phase === "discard" ||
        decision.phase === "afterCall" ||
        decision.phase === "lastDiscard" ||
        decision.phase === "robKan" ||
        decision.phase === "declaration" ||
        decision.phase === "interval"))
  );
}

function matches(key: DecisionKey, view: BoardSnapshot): boolean {
  return (
    key.matchId === view.matchId &&
    key.handId === view.handId &&
    key.version === view.version &&
    key.seat === view.board.seat &&
    view.decision?.seat === key.seat &&
    view.decision.receiptId === key.receiptId
  );
}

export function createBoardChannel(onState: (state: BoardChannelState) => void) {
  let state: BoardChannelState = { snapshot: null, connection: "disconnected", generation: null };
  let session: Session | null = null;
  let pending: Pending | null = null;
  let attempted: DecisionKey | null = null;
  let surrendered: SurrenderInput | null = null;
  let refused = false;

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
    current.generation = message.generation;
    if (
      surrendered &&
      (surrendered.matchId !== next.matchId ||
        surrendered.handId !== next.handId ||
        surrendered.version !== next.version)
    )
      surrendered = null;
    if (attempted && !matches(attempted, next)) attempted = null;
    if (pending && (next.lastOperationId === pending.operationId || !matches(pending, next)))
      pending = null;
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
      if (state.connection !== "connected" || !current || !view || pending || surrendered)
        return false;
      const key = {
        matchId: input.matchId,
        handId: input.handId,
        version: input.version,
        receiptId: input.receiptId,
        seat: view.board.seat,
      };
      if (!matches(key, view) || (attempted && matches(attempted, view))) return false;
      const payload = JSON.stringify(input);
      pending = { ...key, operationId: input.operationId, payload, retried: false };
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
      notify({ snapshot: null, connection: "disposed", generation: null });
    },
  };
}
