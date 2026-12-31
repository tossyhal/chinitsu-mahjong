import type { createRoundEngine, Mode, Replay, RoundState } from "../../engine-wasm/src/bridge.ts";
import {
  adjudicate,
  markSettled,
  nextDeadline,
  type Clock,
  type ClockEvent,
  type Seat,
} from "./deadlines.ts";
import {
  countRound,
  unpresented,
  type EndResult,
  type Hand,
  type HandStore,
  type Match,
  type Result,
} from "./hand-model.ts";
import { chooseRandom, createHandRandomness, type HandRandomness } from "./random.ts";
import {
  acceptAction,
  type AllowedAction,
  type ReceiptContext,
  type ReceiptStep,
} from "./receipts.ts";
import { roundDecision, timeoutAction, toReplayAction } from "./round-actions.ts";
import { seatView } from "./seat-view.ts";

export { countRound, unpresented } from "./hand-model.ts";
export type { EndResult, Hand, HandStore } from "./hand-model.ts";

const seats = ["A", "B"] as const;
type Opening = Pick<Replay, "points" | "honba" | "deposits"> & {
  handId: string;
  dealer: Seat;
  mode?: Mode;
  handNumber?: number;
};
type Unsettled = Extract<Hand, { replay: Replay }>;
type Settled = Extract<Hand, { kind: "settled" }>;
type Change = Extract<ReceiptStep, { kind: "accepted" | "timeout" }>;
type Offer = Extract<ClockEvent, { type: "offer" }>;
type Engine = Pick<ReturnType<typeof createRoundEngine>, "run" | "finalize">;

function interval(hand: Settled, seat: Seat) {
  const drawOfferedBy = hand.accepted.find((r) => r.action.type === "offerDraw")?.seat ?? null;
  const possible = hand.match.mode === "deathmatch" && hand.clock.decision?.pending.length === 2;
  return {
    drawOfferedBy,
    canOfferDraw: possible && drawOfferedBy === null,
    canAcceptDraw: possible && drawOfferedBy !== null && drawOfferedBy !== seat,
  };
}

function decisionView(hand: Hand, seat: Seat) {
  const decision = hand.clock.decision;
  if (!decision) return null;
  const { receiptId, openedAt, deadline, phase, pending } = decision;
  const common = { receiptId, openedAt, deadline, phase };
  // 相手の申告状況や受付順を pending 配列から漏らさない。
  if (phase === "declaration" || phase === "interval")
    return {
      ...common,
      seat,
      submitted: !pending.includes(seat),
      ...(hand.kind === "settled" ? interval(hand, seat) : {}),
    };
  return { ...common, seat: pending[0] };
}

/** 卓がイベントを直列化し、保存に失敗したら次の入力より先に永続状態を再読込する。 */
export function createHandFlow(
  engine: Engine,
  store: HandStore,
  now: () => number,
  reserveNext?: (intervalId: number, at: number) => void,
) {
  let publishing: { hand: Unsettled; state: RoundState } | null = null;

  function replay(hand: Unsettled, declarations?: [boolean, boolean]): RoundState {
    if (hand.replay.actions.length !== hand.version) throw new Error("Hand version mismatch");
    const { mode, handNumber } = hand.match;
    const state = engine.run({ ...hand.replay, match: { mode, handNumber, declarations } });
    if (state.status === "error" || !state.inventory_valid) throw new Error("Hand replay failed");
    return state;
  }

  function deal(
    clock: Clock,
    opening: Opening,
    random: HandRandomness,
    match: Match,
    startedAt: number,
  ): Unsettled {
    if (clock.decision || clock.result || clock.handId === opening.handId)
      throw new Error("Invalid hand start");
    const { handId, dealer, points, deposits, honba } = opening;
    return {
      kind: "playing",
      handId,
      startedAt,
      match,
      version: 0,
      clock,
      accepted: [],
      replay: {
        order: random.order,
        dealer: dealer === "A" ? 0 : 1,
        points,
        deposits,
        honba,
        actions: [],
      },
      tileIds: random.tileIds,
    };
  }

  async function start(
    clock: Clock,
    opening: Opening,
    random: HandRandomness = createHandRandomness(),
  ) {
    const match: Match = {
      mode: opening.mode ?? "deathmatch",
      handNumber: opening.handNumber ?? 1,
      wins: { A: 0, B: 0 },
      chombos: { A: 0, B: 0 },
    };
    const hand = deal(clock, opening, random, match, now());
    return present(hand, replay(hand), clock, "initial");
  }

  function clockEnd(clock: Clock) {
    return clock.result?.kind === "disconnect" || clock.result?.kind === "invalid";
  }

  async function stop(hand: Hand, clock: Clock, before?: Hand) {
    const end = clock.result;
    const original = (before ?? hand).clock.connections;
    if (
      store.resolveDisconnect &&
      end?.kind === "invalid" &&
      end.reason === "serviceFailure" &&
      original.A.disconnectedAt !== null &&
      original.B.disconnectedAt !== null
    ) {
      for (const seat of seats) {
        const current = clock.connections[seat];
        const peer: Seat = seat === "A" ? "B" : "A";
        const other = original[peer];
        if (
          current.generation === original[seat].generation + 1 &&
          current.disconnectedAt === null &&
          clock.connections[peer].disconnectedAt === other.disconnectedAt &&
          other.disconnectedAt !== null &&
          end.at - other.disconnectedAt >= 60_000 &&
          end.at < Math.max(original.A.disconnectedAt, original.B.disconnectedAt) + 10_000
        )
          await store.resolveDisconnect({
            ...hand,
            clock: { ...clock, result: { kind: "disconnect", loser: peer, at: end.at } },
          });
      }
    }
    before ??= clockEnd(clock) && !hand.clock.result ? hand : undefined;
    if (hand.kind === "settled") return saveHand({ ...hand, clock }, before);
    const { points, deposits } = hand.kind === "cancelled" ? hand : hand.replay;
    return saveHand(
      {
        kind: "cancelled",
        handId: hand.handId,
        startedAt: hand.startedAt,
        match: hand.match,
        version: hand.version,
        clock,
        points,
        deposits,
        accepted: [],
      },
      before,
    );
  }

  function outcome(hand: Hand): EndResult {
    const end = hand.clock.result;
    if (!end || "replay" in hand) throw new Error("Missing match result");
    if (end.kind === "invalid") return { kind: end.kind, reason: end.reason, at: end.at };
    const balance = hand.kind === "settled" ? hand.result : hand;
    const { points, bankrupt } = engine.finalize(balance.points, balance.deposits);
    let loser: Seat | null;
    if (end.kind !== "settled") loser = end.loser;
    else if (bankrupt !== null) loser = seats[bankrupt];
    else {
      if (hand.kind !== "settled") throw new Error("Missing settlement");
      const progress = hand.result.progress;
      if (progress?.kind === "finished")
        loser = progress.winner === null ? null : seats[1 - progress.winner];
      else if (
        hand.match.mode === "deathmatch" &&
        hand.accepted.some((r) => r.action.type === "acceptDraw")
      )
        loser = null;
      else throw new Error("Missing match result");
    }
    return {
      kind: end.kind,
      loser,
      at: end.at,
      points: { A: points[0], B: points[1] },
      wins: hand.match.wins,
      chombos: hand.match.chombos,
      durationMs: end.at - (hand.startedAt ?? end.at),
    };
  }

  function offer(hand: Hand, state: RoundState): Offer {
    const { clock, handId, version } = hand;
    const common = {
      type: "offer" as const,
      matchId: clock.matchId,
      handId,
      version,
      receiptId: clock.lastReceiptId + 1,
    };
    if (hand.kind === "settled" && hand.result.progress?.kind === "next")
      return { ...common, phase: "interval" };
    if (hand.kind === "draw_pending" && state.status === "draw_pending") {
      const [a, b] = state.players;
      if (a.riichi && b.riichi) throw new Error("No declaration pending");
      return {
        ...common,
        phase: "declaration",
        pending: a.riichi ? ["B"] : b.riichi ? ["A"] : ["A", "B"],
      };
    }
    const decision = hand.kind === "playing" && roundDecision(state, hand.tileIds);
    if (!decision) throw new Error("Missing hand decision");
    return { ...common, phase: decision.phase, seat: decision.seat };
  }

  type Presentation = "action" | "reconnect" | "initial" | "recovery";

  async function open(
    hand: Hand,
    state: RoundState,
    event: Offer,
    source: Presentation,
    before: Hand,
  ) {
    const publish = await store.prepareOpen();
    const next = adjudicate(hand.clock, now(), event);
    if (next.kind === "ended") {
      if (seats.some((seat) => typeof hand.clock.connections[seat].resumePending === "object"))
        return "held" as const;
      // 受理済みの手を正常に保存した場合は、準備中に来た切断期限を障害扱いしない。
      // 未提示からの復帰は、入口で成立した双方不在の解除を取り消さない。
      if (source === "action") await stop(hand, next.clock, before);
      else if (source === "reconnect") await cancelInterrupted(hand, next.clock, before);
      else return "held" as const;
      return "ended" as const;
    }
    if (next.kind !== "accepted") throw new Error("Cannot open decision");
    const opened = { ...hand, clock: next.clock };
    if ("replay" in opened) publishing = { hand: opened, state };
    try {
      publish(opened);
    } finally {
      publishing = null;
    }
    return "opened" as const;
  }

  async function present(
    hand: Hand,
    state: RoundState,
    pendingClock: Clock,
    source: Presentation,
    before?: Hand,
  ) {
    if (hand.clock.result) return stop(hand, hand.clock, before);
    const event = offer(hand, state);
    // 再接続を伴う時間切れでも新世代は受付の提示と同時に有効にする。
    const pending = { ...hand, clock: pendingClock };
    await saveHand(pending, before);
    return open(hand, state, event, source, pending);
  }

  function settle(hand: Unsettled, result: Result, clock: Clock): Settled {
    if (!result.progress) throw new Error("Missing match progression");
    return {
      kind: "settled",
      handId: hand.handId,
      settlementId: hand.handId,
      startedAt: hand.startedAt,
      version: hand.version,
      match: countRound(hand.match, result),
      result,
      accepted: hand.accepted,
      dealer: seats[hand.replay.dealer],
      honba: hand.replay.honba,
      clock,
    };
  }

  async function recover(hand: Hand, beforeReconnect?: Clock) {
    if (!unpresented(hand) || hand.kind === "cancelled") return "ignored" as const;
    const source = beforeReconnect ? "reconnect" : "recovery";
    const state = hand.kind === "settled" ? hand.result : replay(hand);
    // 旧形式では両者リーチでも申告待ちが保存された。初局の強制開示に手動受付はない。
    if (
      hand.kind === "draw_pending" &&
      state.status === "draw_pending" &&
      state.players.every((p) => p.riichi)
    ) {
      const result = replay(hand, [true, true]);
      if (result.status !== "draw_settled" || result.progress?.kind !== "next")
        throw new Error("Invalid legacy draw");
      return present(
        settle(hand, result, hand.clock),
        result,
        beforeReconnect ?? hand.clock,
        source,
      );
    }
    const before = beforeReconnect ? { ...hand, clock: beforeReconnect } : hand;
    return open(hand, state, offer(hand, state), source, before);
  }

  function restore(hand: Unsettled) {
    const state =
      publishing?.hand === hand && hand.replay.actions.length === hand.version
        ? publishing.state
        : replay(hand);
    const decision = roundDecision(state, hand.tileIds);
    const open = hand.clock.decision;
    if (
      !open ||
      hand.clock.handId !== hand.handId ||
      open.handId !== hand.handId ||
      open.version !== hand.version ||
      open.receiptId !== hand.clock.lastReceiptId
    )
      throw new Error("Hand decision mismatch");
    if (hand.kind === "draw_pending") {
      if (
        state.status !== "draw_pending" ||
        open.phase !== "declaration" ||
        seats.some(
          (seat, i) =>
            open.pending.includes(seat) !==
            (!state.players[i].riichi &&
              !hand.accepted.some((r) => r.receiptId === open.receiptId && r.seat === seat)),
        )
      )
        throw new Error("Draw state mismatch");
    } else if (
      !decision ||
      open.phase !== decision.phase ||
      open.pending.length !== 1 ||
      open.pending[0] !== decision.seat
    )
      throw new Error("Hand decision mismatch");
    return { state, decision };
  }

  function view(hand: Hand, seat: Seat) {
    if (
      (hand.clock.result && hand.clock.result.kind !== "settled") ||
      hand.kind === "cancelled" ||
      unpresented(hand)
    )
      throw new Error("Hand not available");
    const board =
      hand.kind === "settled"
        ? seatView(hand.result, seat, { dealer: hand.dealer, honba: hand.honba, tileIds: null })
        : seatView(restore(hand).state, seat, {
            dealer: seats[hand.replay.dealer],
            honba: hand.replay.honba,
            tileIds: hand.tileIds,
          });
    return {
      matchId: hand.clock.matchId,
      handId: hand.handId,
      version: hand.version,
      mode: hand.match.mode,
      handNumber: hand.match.handNumber,
      board,
      decision: decisionView(hand, seat),
      reserveMs: { A: hand.clock.reserveMs.A, B: hand.clock.reserveMs.B },
      lastOperationId: hand.accepted.findLast((r) => r.seat === seat)?.operationId ?? null,
    };
  }

  async function receive(
    hand: Hand,
    at: number,
    connection: ReceiptContext["connection"],
    input: unknown,
  ) {
    if (hand.clock.result || hand.kind === "cancelled") return "ended";
    if (unpresented(hand)) return "held";
    const active = hand.kind === "settled" ? null : restore(hand);
    const decision = active?.decision;
    let allowedActions: readonly AllowedAction[];
    if (hand.kind === "settled") {
      const { canOfferDraw, canAcceptDraw } = interval(hand, connection.seat);
      const actions: AllowedAction[] = [{ type: "nextHand" }];
      if (canOfferDraw) actions.push({ type: "offerDraw" });
      if (canAcceptDraw) actions.push({ type: "acceptDraw" });
      allowedActions = actions;
    } else allowedActions = decision?.allowedActions ?? [{ type: "tenpai" }, { type: "noten" }];
    const step = acceptAction(
      {
        clock: hand.clock,
        version: hand.version,
        at,
        connection,
        accepted: hand.accepted,
        allowedActions,
        ownedTileIds: decision?.ownedTileIds ?? [],
      },
      input,
    );
    if (step.kind === "ended") await stop(hand, step.clock);
    if (step.kind !== "accepted" && step.kind !== "timeout") return step.kind;
    return apply(hand, step, at, { type: "alarm" }, active?.state);
  }

  // 権限交代の前に到来済みの期限は処理済み。再照合で操作を保留した間の期限だけが対象。
  async function resolveLoginHold(hand: Hand, at: number) {
    const due = nextDeadline(hand.clock);
    if (!due || at < due.at) return false;
    await stop(hand, {
      ...hand.clock,
      decision: null,
      result:
        due.kind === "invalid" ? due : { kind: "invalid", reason: "serviceFailure", at: due.at },
    });
    return true;
  }

  /** 切断の経過を立証できない対戦を、敗北を記録せずに終える。 */
  async function interrupt(saved: Hand, at: number) {
    const hand = { ...saved };
    delete hand.pendingPresence;
    await stop(hand, {
      ...hand.clock,
      decision: null,
      result: { kind: "invalid", reason: "serviceFailure", at },
    });
  }

  async function resolveHeld(hand: Hand, at: number) {
    if (!unpresented(hand)) return "ignored" as const;
    const step = adjudicate(hand.clock, at, { type: "alarm" });
    if (step.kind !== "ended") return "held" as const;
    await cancelInterrupted(hand, step.clock);
    return "ended" as const;
  }

  function cancelInterrupted(hand: Hand, clock: Clock, before?: Hand) {
    const end = clock.result;
    if (end?.kind === "invalid") return stop(hand, clock, before);
    if (end?.kind !== "disconnect") throw new Error("Missing disconnect deadline");
    return stop(
      hand,
      { ...clock, result: { kind: "invalid", reason: "serviceFailure", at: end.at } },
      before,
    );
  }

  async function saveHand(next: Hand, before?: Hand) {
    if (
      store.resolveDisconnect &&
      (next.clock.result?.kind === "disconnect" ||
        (next.clock.result?.kind === "invalid" && next.clock.result.reason === "bothMissing"))
    )
      next = await store.resolveDisconnect(next);
    if (!before) return store.save(next);
    try {
      await store.save(next);
    } catch (error) {
      try {
        if (
          !before.clock.result &&
          before.kind !== "cancelled" &&
          store.load &&
          JSON.stringify(store.load()) === JSON.stringify(before)
        )
          await store.save(next);
      } catch {
        // Preserve the original save failure when reconciliation also fails.
      }
      throw error;
    }
  }

  async function presence(
    hand: Hand,
    at: number,
    connection: ReceiptContext["connection"],
    type: "disconnect" | "missingSocket" | "reconnect",
    resumePending = false,
  ): Promise<"accepted" | "ignored" | "held" | "ended"> {
    if (hand.clock.result || hand.kind === "cancelled") return "ended";
    const event = {
      ...connection,
      type,
      matchId: hand.clock.matchId,
      ...(resumePending ? { resumePending: true as const } : {}),
    };
    const step = adjudicate(hand.clock, at, event);
    if (unpresented(hand)) {
      // 双方不在からの復帰で初めて相手の期限が成立した場合、復帰を捨てると
      // その後も双方不在だったと誤認する。未提示のまま敗北は確定しない。
      if (
        step.kind === "ended" &&
        (step.clock.result?.kind === "invalid" ||
          (type === "reconnect" &&
            hand.clock.connections.A.disconnectedAt !== null &&
            hand.clock.connections.B.disconnectedAt !== null))
      ) {
        await cancelInterrupted(hand, step.clock);
        return "ended";
      }
      if (step.kind !== "accepted") return "held";
      if (type === "reconnect") {
        const result = await recover({ ...hand, clock: step.clock }, hand.clock);
        if (result === "ended") return "ended";
        return result === "opened" ? "accepted" : "held";
      }
      await saveHand({ ...hand, clock: step.clock }, type === "disconnect" ? hand : undefined);
      return "held";
    }
    if (step.kind === "timeout") {
      const result = await apply(hand, step, at, event);
      return result === "timeout" ? "ignored" : result;
    }
    if (step.kind === "ended") await stop(hand, step.clock);
    if (step.kind === "accepted")
      await saveHand({ ...hand, clock: step.clock }, type === "disconnect" ? hand : undefined);
    return step.kind;
  }

  async function alarm(hand: Hand, at: number, pendingPresence = false) {
    const step = adjudicate(hand.clock, at, { type: "alarm" });
    const pendingLoss =
      pendingPresence && step.clock.result?.kind === "disconnect" && step.clock.result.at === at;
    if (unpresented(hand) && step.clock.result?.kind !== "invalid" && !pendingLoss) return "held";
    if (step.kind === "ended") await stop(hand, step.clock);
    if (step.kind !== "timeout") return step.kind;
    return apply(hand, step, at, { type: "alarm" });
  }

  async function apply(
    hand: Hand,
    step: Change,
    at: number,
    event: ClockEvent,
    current?: RoundState,
  ) {
    if (hand.kind === "cancelled") throw new Error("Cancelled hand");
    const before =
      step.kind === "timeout" &&
      event.type === "disconnect" &&
      event.matchId === hand.clock.matchId &&
      event.generation === hand.clock.connections[event.seat].generation &&
      hand.clock.connections[event.seat].disconnectedAt === null
        ? hand
        : undefined;
    const accepted = step.kind === "accepted" ? [...hand.accepted, step.receipt] : hand.accepted;
    if (step.kind === "accepted" && step.receipt.action.type === "acceptDraw") {
      await store.save({ ...hand, accepted, clock: markSettled(step.clock, at) });
      return "accepted" as const;
    }
    if (step.clock.decision) {
      await store.save({ ...hand, accepted, clock: step.clock });
      return "accepted" as const;
    }
    // 期限分の精算が先なら、その時点の終了を後着の切断・復帰で覆さない。
    const next = step.kind === "timeout" ? adjudicate(step.clock, at, event) : step;
    const clock = next.clock;
    const pendingClock = event.type === "reconnect" ? step.clock : clock;
    const applied = next.kind === "ignored" ? "timeout" : next.kind;
    if (hand.kind === "settled") {
      const { points, deposits, progress } = hand.result;
      if (progress?.kind !== "next") throw new Error("Missing next hand");
      if (clock.result) {
        await stop(hand, clock, before);
        return "ended" as const;
      }
      // 再局では局番号が変わらず、保存前の再試行では新しい局IDが変わる。
      reserveNext?.(hand.clock.lastReceiptId, at);
      const dealt = deal(
        clock,
        {
          handId: crypto.randomUUID(),
          dealer: seats[progress.dealer],
          honba: progress.honba,
          points,
          deposits,
        },
        createHandRandomness(),
        { ...hand.match, handNumber: progress.handNumber },
        hand.startedAt,
      );
      const result = await present(dealt, replay(dealt), pendingClock, "action", before);
      return result === "ended" || result === "held" ? result : applied;
    }
    const active = current ?? restore(hand).state;
    const updated: Unsettled = { ...hand, clock, accepted };
    let state: RoundState;
    if (hand.kind === "playing") {
      const action =
        step.kind === "accepted"
          ? toReplayAction(step.receipt, hand.tileIds)
          : timeoutAction(active, hand.tileIds, step.expired, chooseRandom);
      updated.version++;
      updated.replay = { ...hand.replay, actions: [...hand.replay.actions, action] };
      state = replay(updated);
      if (state.status === "draw_pending") {
        updated.kind = "draw_pending";
        if (state.players.every((p) => p.riichi)) state = replay(updated, [true, true]);
      }
    } else {
      const declared = (seat: Seat) =>
        accepted.some((r) => r.seat === seat && r.action.type === "tenpai");
      state = replay(updated, [declared("A"), declared("B")]);
      updated.version++;
    }
    let saved: Hand = updated;
    if (state.status !== "ongoing" && state.status !== "draw_pending") {
      const end = state.progress?.kind === "finished";
      saved = settle(
        updated,
        state,
        end ? markSettled(step.clock, step.kind === "timeout" ? step.expired.deadline : at) : clock,
      );
    }
    const result = await present(
      saved,
      state,
      pendingClock,
      "action",
      before ?? (step.kind === "timeout" && clockEnd(saved.clock) ? hand : undefined),
    );
    if (saved.clock.result && step.kind === "timeout") return "ended" as const;
    return result === "ended" || result === "held" ? result : applied;
  }
  return {
    start,
    receive,
    presence,
    alarm,
    recover,
    interrupt,
    resolveHeld,
    resolveLoginHold,
    view,
    outcome,
  };
}
