import type { GameMode } from "../lobby/protocol";

export type RematchView = {
  status:
    | "checking"
    | "open"
    | "offered"
    | "waiting"
    | "closed"
    | "expired"
    | "capacity"
    | "unavailable";
  mode: GameMode | null;
  deadline: number | null;
  elapsedDeadline?: number;
  serverDeadline?: number;
  returning?: boolean;
  recheck?: boolean;
};

export type RematchChoice = "status" | "accept" | "decline";
type Reply = Record<string, unknown>;

export function isRoomId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
  );
}

export function readOffer({ rematch, serverNow }: Reply, previousRoom: string): RematchView {
  if (
    !rematch ||
    typeof rematch !== "object" ||
    typeof serverNow !== "number" ||
    !Number.isSafeInteger(serverNow) ||
    serverNow < 0
  )
    throw new Error();
  const { status, roomId, mode, expiresAt } = rematch as Reply;
  if (status === "expired" || status === "closed") return { status, mode: null, deadline: null };
  if (
    (status !== "waiting" && status !== "offered" && status !== "open") ||
    roomId !== previousRoom ||
    (mode !== "deathmatch" && mode !== "east" && mode !== "half") ||
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt < 0 ||
    expiresAt > serverNow + 60_000
  )
    throw new Error();
  const remaining = Math.max(0, expiresAt - serverNow);
  return {
    status,
    mode,
    deadline: Date.now() + remaining,
    elapsedDeadline: performance.now() + remaining,
    serverDeadline: expiresAt,
  };
}

function delayUntil(deadline: number, now: number): number {
  const whole = Math.max(0, Math.floor(deadline - now));
  return now + whole < deadline ? whole + 1 : whole;
}

type Handlers = {
  send: (choice: RematchChoice, signal: AbortSignal) => Promise<Reply>;
  show: (view: RematchView, busy: boolean, error: string) => void;
  start: (id: string, room: unknown, mode: GameMode | null) => void;
  unauthorized: () => void;
  leave: () => void;
};

export function createRematch(previousRoom: string, handlers: Handlers, initial?: RematchView) {
  let view: RematchView = initial ?? { status: "checking", mode: null, deadline: null };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cutoffTimer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  let busy = false;
  let leaving = false;
  let disposed = false;
  let error = "";
  let possiblyAccepted = initial
    ? ["waiting", "checking", "unavailable"].includes(initial.status)
    : undefined;
  // 有効な同意がD1に届く前に期限の照会が追い越すことがある。受付は延ばさず、成立だけを追う。
  const settlementMs = 10_000;
  const now = performance.now();
  const initialUntil =
    initial?.deadline == null
      ? null
      : (initial.elapsedDeadline ?? now + initial.deadline - Date.now());
  if (initialUntil !== null) view = { ...view, elapsedDeadline: initialUntil };
  const retryUntil = now + 60_000 + settlementMs;
  // 再読み込み後の最初の照会では、直前の端末が同意済みかまだ分からない。
  let checkUntil = (initialUntil ?? now) + settlementMs;
  let knownUntil = initialUntil;
  let serverDeadlineUpperBound = initial?.serverDeadline;
  let autoUntil = initialUntil === null ? null : checkUntil;

  function cancel() {
    clearTimeout(timer);
    clearTimeout(cutoffTimer);
    controller?.abort();
    controller = undefined;
  }

  function stopForRecheck() {
    if (disposed || view.recheck || view.status === "closed" || view.status === "expired") return;
    view = { ...view, status: "unavailable", deadline: null, returning: false, recheck: true };
    handlers.show(view, busy, error);
  }

  function schedule() {
    if (disposed || view.recheck || view.status === "closed" || view.status === "expired") return;
    const now = performance.now();
    if (autoUntil !== null && now >= autoUntil) {
      stopForRecheck();
      return;
    }
    if (autoUntil === null && view.status === "unavailable" && now >= retryUntil) return;
    const period =
      view.status === "unavailable"
        ? 1000
        : view.status === "waiting" || view.status === "checking"
          ? 2000
          : 5000;
    const next =
      view.deadline === null || knownUntil === null || knownUntil <= now
        ? now + period
        : Math.min(now + period, knownUntil);
    timer = setTimeout(
      () => void respond("status", true),
      delayUntil(autoUntil === null ? next : Math.min(next, autoUntil), now),
    );
  }

  async function respond(action: RematchChoice | "lobby", automatic = false) {
    if (disposed || busy) return;
    const wasRecheck = !!view.recheck;
    if (autoUntil !== null && performance.now() >= autoUntil) stopForRecheck();
    if (view.recheck) {
      if (action === "lobby") handlers.leave();
      if (action !== "status" || (automatic && wasRecheck)) return;
    } else if (view.status === "closed" || view.status === "expired") {
      if (action === "lobby") handlers.leave();
      return;
    }
    if (
      action === "accept" &&
      (view.deadline === null ||
        knownUntil === null ||
        performance.now() >= knownUntil ||
        !["open", "offered", "capacity"].includes(view.status))
    )
      return;
    cancel();
    const choice = action === "lobby" ? "decline" : action;
    if (!automatic) error = "";
    if (action !== "status") leaving = action === "lobby";
    const current = new AbortController();
    controller = current;
    busy = choice !== "status";
    if (busy) handlers.show(view, true, "");
    const timeout = setTimeout(() => current.abort(), 4000);
    if (autoUntil !== null && !view.recheck) {
      cutoffTimer = setTimeout(
        () => {
          if (controller === current) stopForRecheck();
        },
        delayUntil(autoUntil, performance.now()),
      );
    }
    try {
      const data = await handlers.send(choice, current.signal);
      if (current !== controller) return;
      current.signal.throwIfAborted();
      const reply = data.rematch as Reply | undefined;
      if (reply?.status === "started") {
        if (!isRoomId(reply.roomId) || reply.roomId === previousRoom) throw new Error();
        handlers.start(reply.roomId, data.room, view.mode);
        return;
      }
      if (reply?.status === "capacity" && choice === "accept") {
        checkUntil = 0;
        view = { ...view, status: "capacity" };
      } else {
        let next = readOffer(data, previousRoom);
        if (next.mode && view.mode && next.mode !== view.mode) throw new Error();
        if (wasRecheck) {
          view =
            next.status === "closed" || (next.status === "expired" && possiblyAccepted === false)
              ? next
              : { ...view, status: "expired" };
          return;
        }
        if (
          next.status === "waiting" ||
          (next.status === "expired" && (choice === "accept" || possiblyAccepted === undefined))
        )
          possiblyAccepted = true;
        else if (
          possiblyAccepted === undefined &&
          (next.status === "open" || next.status === "offered")
        )
          possiblyAccepted = false;
        if (next.elapsedDeadline !== undefined) {
          const now = performance.now();
          if (autoUntil !== null && now >= autoUntil) {
            stopForRecheck();
            return;
          }
          const firstDeadline = knownUntil === null;
          knownUntil = Math.min(knownUntil ?? Infinity, next.elapsedDeadline);
          if (next.serverDeadline !== undefined)
            serverDeadlineUpperBound = Math.min(
              serverDeadlineUpperBound ?? Infinity,
              next.serverDeadline,
            );
          next = { ...next, elapsedDeadline: knownUntil, serverDeadline: serverDeadlineUpperBound };
          autoUntil = firstDeadline
            ? knownUntil + settlementMs
            : Math.min(autoUntil ?? Infinity, knownUntil + settlementMs);
          checkUntil = autoUntil;
        } else if (next.status === "expired") {
          const now = performance.now();
          if (serverDeadlineUpperBound === undefined) {
            serverDeadlineUpperBound = data.serverNow as number;
            knownUntil = Math.min(knownUntil ?? Infinity, now);
            autoUntil ??= checkUntil;
          } else {
            const remaining = serverDeadlineUpperBound - (data.serverNow as number);
            knownUntil = Math.min(knownUntil ?? Infinity, now + remaining);
            autoUntil = Math.min(
              autoUntil ?? Infinity,
              now + Math.max(0, remaining + settlementMs),
            );
            checkUntil = Math.min(checkUntil, autoUntil);
          }
        }
        if (next.status === "expired" && performance.now() < checkUntil) {
          view = { ...view, status: "checking", deadline: null, returning: leaving };
          return;
        }
        if (next.status === "closed" || next.status === "expired") {
          error = "";
          if (leaving) {
            handlers.leave();
            return;
          }
          if (next.status === "expired" && possiblyAccepted) {
            view = { ...view, status: "expired", deadline: null, recheck: true };
            return;
          }
        }
        if (leaving) {
          leaving = false;
          error = "辞退を確認できませんでした。もう一度ロビーに戻ってください。";
        }
        view = next;
      }
    } catch (cause) {
      if (current !== controller) return;
      if (cause instanceof Response && cause.status === 401) {
        handlers.unauthorized();
        return;
      }
      // These responses are rejected before consent; later table failures remain uncertain.
      if (
        choice === "accept" &&
        !(cause instanceof Response && [400, 403, 405, 413, 415, 429].includes(cause.status))
      )
        possiblyAccepted = true;
      view = { ...view, status: "unavailable", returning: false };
      if (autoUntil !== null && performance.now() >= autoUntil) stopForRecheck();
      if (cause instanceof Response && cause.status === 429)
        error = "操作が続いています。少し待ってからお試しください。";
    } finally {
      clearTimeout(timeout);
      if (controller === current) {
        clearTimeout(cutoffTimer);
        controller = undefined;
        busy = false;
        handlers.show(view, false, error);
        schedule();
      }
    }
  }

  return {
    begin() {
      handlers.show(view, false, "");
      if (initial) schedule();
      else void respond("status");
    },
    respond,
    dispose() {
      disposed = true;
      cancel();
    },
  };
}
