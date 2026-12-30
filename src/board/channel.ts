import { permissions, sharedActionResolved } from "./permissions";
import type { BoardSnapshot, ConfirmedInput, Seat, SurrenderInput } from "./protocol";
import { integer, object, snapshot } from "./snapshot";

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
  recoverable?: boolean;
  resyncing?: boolean;
}>;

type DecisionKey = {
  matchId: string;
  handId: string;
  version: number;
  receiptId: number;
  seat: Seat;
  phase: NonNullable<BoardSnapshot["decision"]>["phase"];
};
type Attempt = DecisionKey & {
  operationId: string;
  action: ConfirmedInput["action"]["type"];
};
type Pending = Attempt & {
  payload: string;
  retried: boolean;
};
type SocketHooks = {
  beforeMessage?: (message: Record<string, unknown>, event: Event) => boolean;
  afterClose?: (event: CloseEvent) => void;
};

type Session = {
  socket: BoardSocket;
  generation: number | null;
  failed: boolean;
  message: EventListener;
  close: EventListener;
};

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
  let closeHook: { socket: BoardSocket; listener: EventListener } | null = null;
  let pending: Pending | null = null;
  let attempted: Attempt | null = null;
  let abandoned = false;
  let surrendered: SurrenderInput | null = null;
  let refused = false;
  let manualSync = false;
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let recoverable = false;
  let settledSnapshots = 0;
  // 受付IDは対戦内で増加する。無制限のデスマッチでも過去の局IDは保持しない。
  let latestReceipt = 0;
  let sharedKey: string | null = null;
  let closedShared = new Set<string>();
  let seenOperations = new Set<string>();
  let offerCleared = false;
  let acceptWithdrawn = false;

  function notify(next: BoardChannelState) {
    const { recoverable: _recoverable, ...rest } = next;
    state = recoverable ? { ...rest, recoverable: true } : rest;
    onState(state);
  }

  function clearRecovery() {
    clearTimeout(recoveryTimer);
    recoveryTimer = undefined;
    recoverable = false;
  }

  function waitForRecovery() {
    clearRecovery();
    recoveryTimer = setTimeout(() => {
      recoveryTimer = undefined;
      if (!pending && !surrendered && !abandoned) return;
      recoverable = true;
      notify(state);
    }, 4000);
  }

  function detach(keepCloseHook = false) {
    if (session) {
      session.socket.removeEventListener("message", session.message);
      session.socket.removeEventListener("close", session.close);
      session = null;
    }
    if (!keepCloseHook && closeHook) {
      closeHook.socket.removeEventListener("close", closeHook.listener);
      closeHook = null;
    }
  }

  function disconnect(connection: BoardChannelState["connection"], keepCloseHook = false) {
    detach(keepCloseHook);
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

  function receive(current: Session, event: Event, hooks?: SocketHooks) {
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
    if (hooks?.beforeMessage?.(message, event) === false || session !== current) return;
    if (message.type === "replaced") {
      pending = null;
      attempted = null;
      abandoned = false;
      clearRecovery();
      disconnect("replaced");
      return;
    }
    if (message.type === "rejected") {
      surrendered = null;
      if (pending) attempted = null;
      pending = null;
      if (current.generation === null) {
        attempted = null;
        abandoned = false;
        clearRecovery();
        refused = true;
        disconnect("rejected");
      } else {
        if (!abandoned) clearRecovery();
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
    const submitted = pending ?? (abandoned ? attempted : null);
    if (submitted && matches(submitted, next) && next.lastOperationId === submitted.operationId) {
      const decision = next.decision;
      if (
        (decision?.phase === "declaration" && !decision.submitted) ||
        (decision?.phase === "interval" &&
          (submitted.action === "offerDraw" ? decision.canOfferDraw : !decision.submitted))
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
    let resolvedSubmission = false;
    if (submitted) {
      const acknowledged = next.lastOperationId === submitted.operationId;
      const resolved = sharedActionResolved(next, submitted.action, acknowledged);
      if (resolved) attempted = null;
      if (
        acknowledged ||
        !matches(submitted, next) ||
        resolved ||
        (submitted.action !== "offerDraw" && !allowedSharedAction(next, submitted.action))
      ) {
        pending = null;
        abandoned = false;
        resolvedSubmission = true;
      } else if (first && (manualSync || abandoned)) {
        pending = null;
        attempted = null;
        abandoned = false;
      }
    }
    const unresolved = pending !== null || surrendered !== null || abandoned;
    if (!unresolved) clearRecovery();
    if (!unresolved || resolvedSubmission) settledSnapshots += 1;
    const retry = first && !manualSync ? pending : null;
    if (first) manualSync = false;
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
    get hasUnresolvedAction(): boolean {
      return pending !== null || surrendered !== null || abandoned;
    },
    get settledSnapshots(): number {
      return settledSnapshots;
    },
    attach(socket: BoardSocket, hooks?: SocketHooks) {
      if (state.connection === "disposed" || state.connection === "replaced" || refused) return;
      if (session?.socket === socket) return;
      detach();
      surrendered = null;
      if (!pending && !abandoned) clearRecovery();
      if (socket.readyState !== 0 && socket.readyState !== 1) {
        notify({ ...state, connection: "disconnected" });
        return;
      }
      const current: Session = {
        socket,
        generation: null,
        failed: false,
        message: (event) => receive(current, event, hooks),
        close: (event) => {
          if (session !== current) return;
          const replaced = (event as CloseEvent).code === 4001;
          if (replaced) {
            pending = null;
            attempted = null;
            abandoned = false;
            clearRecovery();
          }
          disconnect(
            replaced
              ? "replaced"
              : state.connection === "held" || state.connection === "rejected"
                ? state.connection
                : "disconnected",
            true,
          );
        },
      };
      session = current;
      socket.addEventListener("message", current.message);
      socket.addEventListener("close", current.close);
      notify({ ...state, connection: "connecting" });
      const afterClose = hooks?.afterClose;
      if (session === current && afterClose) {
        const listener: EventListener = (event) => {
          if (closeHook?.listener !== listener) return;
          socket.removeEventListener("close", listener);
          closeHook = null;
          afterClose(event as CloseEvent);
        };
        closeHook = { socket, listener };
        socket.addEventListener("close", listener);
      }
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
      attempted = { ...key, operationId: input.operationId, action: input.action.type };
      pending = { ...attempted, payload, retried: false };
      waitForRecovery();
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
      if (pending) abandoned = true;
      pending = null;
      surrendered = { ...input };
      waitForRecovery();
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
      attempted = null;
      abandoned = false;
      surrendered = null;
      manualSync = false;
      clearRecovery();
      const { recoverable: _recoverable, ...next } = state;
      state = next;
      return state;
    },
    resync() {
      manualSync = true;
      detach();
      notify({ ...state, resyncing: true, connection: "connecting" });
    },
    dispose() {
      if (state.connection === "disposed") return;
      detach();
      pending = null;
      attempted = null;
      abandoned = false;
      surrendered = null;
      clearRecovery();
      closedShared.clear();
      seenOperations.clear();
      notify({ snapshot: null, connection: "disposed", generation: null });
    },
  };
}
