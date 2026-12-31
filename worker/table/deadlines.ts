export type Seat = "A" | "B";
type Pair<T> = Readonly<Record<Seat, T>>;

export const BASIC_MS = 20_000;
export const DECLARATION_MS = 10_000;
export const INTERVAL_MS = 20_000;
export const MAX_RESERVE_MS = 40_000;
const FULL_RESERVE = { A: MAX_RESERVE_MS, B: MAX_RESERVE_MS } as const;

type Connection = {
  generation: number;
  disconnectedAt: number | null;
  failedResume?: true;
  resumePending?: true | { disconnectedAt: number };
};
type Receipt = { handId: string; receiptId: number; version: number };
type Turn = "response" | "discard" | "afterCall" | "robKan" | "lastDiscard";
type Offer = Receipt &
  (
    | { phase: Turn; seat: Seat }
    | { phase: "declaration"; pending: readonly [Seat] | readonly ["A", "B"] }
    | { phase: "interval" }
  );

export type Decision = Receipt & {
  phase: Turn | "declaration" | "interval";
  pending: readonly Seat[];
  openedAt: number;
  deadline: number;
};

type DisconnectResult =
  | { kind: "disconnect"; loser: Seat; at: number }
  | { kind: "invalid"; reason: "bothMissing" | "serviceFailure"; at: number };
type Result =
  | DisconnectResult
  | { kind: "surrender"; loser: Seat; at: number }
  | { kind: "settled"; at: number };

export type Clock = {
  matchId: string;
  connections: Pair<Connection>;
  reserveMs: Pair<number>;
  handId: string | null;
  lastReceiptId: number;
  decision: Decision | null;
  result: Result | null;
};

export type Step =
  | { kind: "timeout"; clock: Clock; expired: Decision }
  | { kind: "ignored" | "accepted" | "ended"; clock: Clock };

type Sender = { matchId: string; seat: Seat; generation: number };
export type ClockEvent =
  | { type: "alarm" }
  | ({ type: "offer"; matchId: string } & Offer)
  | ({ type: "confirm" } & Sender & Receipt)
  | ({
      type: "disconnect" | "missingSocket" | "reconnect" | "surrender";
      resumePending?: true;
    } & Sender);

export function createClock(matchId: string, generations: Pair<number>): Clock {
  return {
    matchId,
    connections: {
      A: { generation: generations.A, disconnectedAt: null },
      B: { generation: generations.B, disconnectedAt: null },
    },
    reserveMs: FULL_RESERVE,
    handId: null,
    lastReceiptId: 0,
    decision: null,
    result: null,
  };
}

function disconnectDeadline({ A, B }: Pair<Connection>): DisconnectResult | null {
  if (A.disconnectedAt !== null && B.disconnectedAt !== null) {
    const since = Math.max(A.disconnectedAt, B.disconnectedAt);
    return { kind: "invalid", reason: "bothMissing", at: since + 10_000 };
  }
  const seat = A.disconnectedAt !== null ? "A" : B.disconnectedAt !== null ? "B" : null;
  if (!seat) return null;
  const connection = seat === "A" ? A : B;
  const at = connection.disconnectedAt! + 60_000;
  return connection.failedResume
    ? { kind: "invalid", reason: "serviceFailure", at }
    : { kind: "disconnect", loser: seat, at };
}

export function mayAdmitResume(clock: Clock, at: number, seat: Seat, generation: number) {
  const connection = clock.connections[seat];
  const deadline = disconnectDeadline(clock.connections);
  return (
    !clock.result &&
    connection.generation === generation &&
    (connection.disconnectedAt === null || at >= connection.disconnectedAt) &&
    (!deadline || at < deadline.at)
  );
}

export function shouldMarkFailedResume(
  saved: Clock | null,
  original: Clock,
  at: number,
  seat: Seat,
  generation: number,
) {
  const before = original.connections[seat];
  const deadline = disconnectDeadline(original.connections);
  const connection = saved?.connections[seat];
  return !!(
    !original.result &&
    before.generation === generation &&
    before.disconnectedAt !== null &&
    at >= before.disconnectedAt &&
    deadline &&
    at < deadline.at &&
    saved &&
    !saved.result &&
    saved.matchId === original.matchId &&
    connection?.generation === before.generation &&
    connection.disconnectedAt === before.disconnectedAt
  );
}

export function nextDeadline(clock: Clock) {
  if (clock.result) return null;
  const loss = disconnectDeadline(clock.connections);
  const decision = clock.decision;
  if (decision && (!loss || decision.deadline < loss.at)) {
    return { kind: "decision", at: decision.deadline, decision } as const;
  }
  return loss;
}

function end(clock: Clock, result: Result): Step {
  return { kind: "ended", clock: { ...clock, decision: null, result } };
}

/** ルール裁定で対戦が終了した場合の印。点数・勝敗の正本は呼び出し元が保持する。 */
export function markSettled(clock: Clock, at: number): Clock {
  return clock.result ? clock : end(clock, { kind: "settled", at }).clock;
}

function consume(clock: Clock, decision: Decision, at: number, pending: readonly Seat[]): Clock {
  const reserveMs = { ...clock.reserveMs };
  if (decision.phase !== "declaration" && decision.phase !== "interval") {
    const spent = Math.max(0, at - decision.openedAt - BASIC_MS);
    for (const seat of decision.pending) reserveMs[seat] -= spent;
  }
  return { ...clock, reserveMs, decision: pending.length ? { ...decision, pending } : null };
}

function offerDecision(clock: Clock, at: number, offer: Offer): Step {
  const { handId, receiptId, version, phase } = offer;
  if (clock.decision || receiptId <= clock.lastReceiptId) return { kind: "ignored", clock };
  const reserveMs = handId === clock.handId ? clock.reserveMs : FULL_RESERVE;
  let pending: readonly Seat[];
  let duration: number;
  if (phase === "interval") {
    pending = ["A", "B"];
    duration = INTERVAL_MS;
  } else if (phase === "declaration") {
    pending = offer.pending;
    duration = DECLARATION_MS;
  } else {
    pending = [offer.seat];
    duration = BASIC_MS + reserveMs[offer.seat];
  }
  const decision = {
    handId,
    receiptId,
    version,
    phase,
    pending,
    openedAt: at,
    deadline: at + duration,
  };
  return {
    kind: "accepted",
    clock: { ...clock, handId, reserveMs, lastReceiptId: receiptId, decision },
  };
}

/**
 * 卓で照合済みのイベントを受付順に渡す。at は入口の時刻（ms）。offer だけは
 * 保存後に提示可能になった時刻を使い、対戦内で単調増加する受付IDを付ける。
 * timeout は元のイベントを未処理。自動操作で対戦終了なら markSettled、続行なら
 * 返った clock に同じ at とイベントを再入力してから、次の判断を提示する。
 */
export function adjudicate(clock: Clock, at: number, event: ClockEvent): Step {
  const ignored = { kind: "ignored", clock } as const;
  if (clock.result) return ignored;
  const due = nextDeadline(clock);
  if (due && due.at <= at) {
    // 通常の切断通知と違い、保存だけ残った世代では期限まで相手が接続していたと証明できない。
    if (
      due.kind === "disconnect" &&
      (event.type === "missingSocket" ||
        (event.type === "disconnect" && !!clock.connections[event.seat].resumePending)) &&
      event.matchId === clock.matchId &&
      event.seat !== due.loser &&
      event.generation === clock.connections[event.seat].generation
    )
      return end(clock, { kind: "invalid", reason: "serviceFailure", at: due.at });
    if (due.kind !== "decision") return end(clock, due);
    const expired = due.decision;
    return { kind: "timeout", clock: consume(clock, expired, due.at, []), expired };
  }
  if (event.type === "alarm" || event.matchId !== clock.matchId) return ignored;
  if (event.type === "offer") return offerDecision(clock, at, event);

  const { seat, generation } = event;
  const current = clock.connections[seat];
  if (generation !== current.generation) return ignored;
  // 引き継ぎも同じ遷移。旧端末の自動復帰には旧世代のまま照合をかける。
  if (event.type === "reconnect") {
    const connections = {
      ...clock.connections,
      [seat]: {
        generation: generation + 1,
        disconnectedAt: null,
        ...(event.resumePending
          ? {
              resumePending:
                current.disconnectedAt !== null &&
                clock.connections[seat === "A" ? "B" : "A"].disconnectedAt !== null
                  ? { disconnectedAt: current.disconnectedAt }
                  : (true as const),
            }
          : {}),
      },
    };
    const resumed = { ...clock, connections };
    const loss = disconnectDeadline(connections);
    if (loss && loss.at <= at) return end(resumed, { ...loss, at });
    return { kind: "accepted", clock: resumed };
  }
  if (current.disconnectedAt !== null) return ignored;
  if (event.type === "disconnect" || event.type === "missingSocket") {
    const connections = {
      ...clock.connections,
      [seat]: {
        generation,
        disconnectedAt: at,
        ...(current.resumePending ? { failedResume: true as const } : {}),
      },
    };
    return { kind: "accepted", clock: { ...clock, connections } };
  }
  if (event.type === "surrender") return end(clock, { kind: "surrender", loser: seat, at });

  const active = clock.decision;
  if (
    event.type !== "confirm" ||
    !active ||
    at < active.openedAt ||
    event.handId !== active.handId ||
    event.receiptId !== active.receiptId ||
    event.version !== active.version ||
    !active.pending.includes(seat)
  )
    return ignored;
  const pending = active.pending.filter((target) => target !== seat);
  return { kind: "accepted", clock: consume(clock, active, at, pending) };
}
