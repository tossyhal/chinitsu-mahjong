import type { createRoundEngine, Replay, RoundState } from "../../engine-wasm/src/bridge.ts";
import type { FinishedResult } from "../accounts/finished.ts";
import { adjudicate, markSettled, type Clock, type ClockEvent, type Seat } from "./deadlines.ts";
import { chooseRandom, createHandRandomness, type HandRandomness } from "./random.ts";
import {
  acceptAction,
  type AcceptedReceipt,
  type ReceiptContext,
  type ReceiptStep,
} from "./receipts.ts";
import { roundDecision, timeoutAction, toReplayAction } from "./round-actions.ts";
import { seatView } from "./seat-view.ts";

type Opening = Pick<Replay, "points" | "honba" | "deposits"> & { handId: string; dealer: Seat };
type Result = Extract<RoundState, { status: "win_settled" | "chombo" }>;
export type Hand = {
  handId: string;
  startedAt: number;
  version: number;
  clock: Clock;
  accepted: readonly AcceptedReceipt[];
} & (
  | { kind: "playing" | "draw_pending"; replay: Replay; tileIds: readonly string[] }
  | { kind: "settled"; settlementId: string; result: Result; dealer: Seat; honba: number }
  | { kind: "cancelled"; points: Replay["points"]; deposits: number }
);

type Unsettled = Extract<Hand, { replay: Replay }>;
export type EndResult = FinishedResult | Extract<Clock["result"], { kind: "invalid" }>;

type Engine = Pick<ReturnType<typeof createRoundEngine>, "run" | "finalize">;

// 局面の保存と通知準備は非同期。最後の受付開始は通知と同じ同期トランザクションで
// 記録する。失敗時は未提示のまま残し、未確定の通知を外に出さない。
export type HandStore = {
  save: (hand: Hand) => Promise<void>;
  prepareOpen: () => Promise<(opened: Hand) => undefined>;
};

/** 卓がイベントを直列化し、保存に失敗したら次の入力より先に永続状態を再読込する。 */
export function createHandFlow(engine: Engine, store: HandStore, now: () => number) {
  function replay(input: Replay): RoundState {
    const state = engine.run(input);
    if (state.status === "error" || !state.inventory_valid) throw new Error("Hand replay failed");
    return state;
  }

  async function start(
    clock: Clock,
    opening: Opening,
    random: HandRandomness = createHandRandomness(),
  ) {
    if (clock.decision || clock.result || clock.handId === opening.handId)
      throw new Error("Invalid hand start");
    const { handId, dealer, points, deposits, honba } = opening;
    const input: Replay = {
      order: random.order,
      dealer: dealer === "A" ? 0 : 1,
      points,
      deposits,
      honba,
      actions: [],
    };
    return commit({
      kind: "playing",
      handId,
      startedAt: now(),
      version: 0,
      clock,
      accepted: [],
      replay: input,
      tileIds: random.tileIds,
    });
  }

  function stop(hand: Hand, clock: Clock) {
    if (hand.kind === "settled") return store.save({ ...hand, clock });
    const { points, deposits } = hand.kind === "cancelled" ? hand : hand.replay;
    return store.save({
      kind: "cancelled",
      handId: hand.handId,
      startedAt: hand.startedAt,
      version: hand.version,
      clock,
      points,
      deposits,
      accepted: [],
    });
  }

  function outcome(hand: Hand): EndResult {
    const end = hand.clock.result;
    if (!end || "replay" in hand) throw new Error("Missing match result");
    if (end.kind === "invalid") return { kind: end.kind, reason: end.reason, at: end.at };
    const balance = hand.kind === "settled" ? hand.result : hand;
    const { points, bankrupt } = engine.finalize(balance.points, balance.deposits);
    const wins = { A: 0, B: 0 };
    const chombos = { A: 0, B: 0 };
    if (hand.kind === "settled") {
      const result = hand.result.phase.outcome;
      if (result.kind === "win") wins[result.winner === 0 ? "A" : "B"]++;
      else chombos[result.offender === 0 ? "A" : "B"]++;
    }
    if (end.kind === "settled" && bankrupt === null) throw new Error("Missing match loser");
    return {
      kind: end.kind,
      loser: end.kind === "settled" ? (bankrupt === 0 ? "A" : "B") : end.loser,
      at: end.at,
      points: { A: points[0], B: points[1] },
      wins,
      chombos,
      durationMs: end.at - (hand.startedAt ?? end.at),
    };
  }

  async function commit(
    hand: Unsettled,
    pendingClock = hand.clock,
    settlement?: { clock: Clock; at: number },
  ) {
    const state = replay(hand.replay);
    const { handId, version, clock, accepted, tileIds } = hand;
    if (state.status === "win_settled" || state.status === "chombo") {
      const { dealer, honba } = context(hand);
      if (!settlement) throw new Error("Missing settlement time");
      // 時間切れの精算で飛んだ場合は、その後に到来した切断期限より先に終了する。
      const { bankrupt } = engine.finalize(state.points, state.deposits);
      await store.save({
        kind: "settled",
        handId,
        startedAt: hand.startedAt,
        version,
        clock: bankrupt === null ? clock : markSettled(settlement.clock, settlement.at),
        accepted,
        settlementId: handId,
        result: state,
        dealer,
        honba,
      });
      return;
    }
    if (clock.result) return stop(hand, clock);
    if (state.status === "draw_pending") {
      await store.save({ ...hand, kind: "draw_pending" });
      return;
    }
    const decision = roundDecision(state, tileIds);
    if (!decision) throw new Error("Missing hand decision");
    // 復帰と時間切れが重なった場合、未提示の自動操作は残すが新接続は受付開始と同時に確定する。
    await store.save({ ...hand, clock: pendingClock });
    return open(hand, decision);
  }

  async function open(hand: Unsettled, decision: NonNullable<ReturnType<typeof roundDecision>>) {
    const { clock, handId, version } = hand;
    const publish = await store.prepareOpen();
    const next = adjudicate(clock, now(), {
      type: "offer",
      matchId: clock.matchId,
      handId,
      version,
      receiptId: clock.lastReceiptId + 1,
      phase: decision.phase,
      seat: decision.seat,
    });
    // 保存中に切断期限を越えた場合、サービス障害による敗北の疑いを先に解消する。
    if (next.kind === "ended") return "held" as const;
    if (next.kind !== "accepted") throw new Error("Cannot open decision");
    publish({ ...hand, clock: next.clock });
    return "opened" as const;
  }

  function unpresented(hand: Hand) {
    return hand.kind === "playing" && !hand.clock.decision && !hand.clock.result;
  }

  /** 保存済みの未提示局面だけを開く。開いた受付の再起算・期限済みの切断裁定はしない。 */
  async function recover(hand: Hand) {
    if (hand.kind !== "playing" || !unpresented(hand)) return "ignored" as const;
    if (hand.replay.actions.length !== hand.version) throw new Error("Hand version mismatch");
    const decision = roundDecision(replay(hand.replay), hand.tileIds);
    if (!decision) throw new Error("Missing hand decision");
    return open(hand, decision);
  }

  function restore(hand: Unsettled) {
    if (hand.replay.actions.length !== hand.version) throw new Error("Hand version mismatch");
    const state = replay(hand.replay);
    if (hand.kind === "draw_pending") {
      if (state.status !== "draw_pending" || hand.clock.decision)
        throw new Error("Draw state mismatch");
      return { state, decision: null };
    }
    const decision = roundDecision(state, hand.tileIds);
    const open = hand.clock.decision;
    if (
      !decision ||
      !open ||
      hand.clock.handId !== hand.handId ||
      open.handId !== hand.handId ||
      open.version !== hand.version ||
      open.receiptId !== hand.clock.lastReceiptId ||
      open.phase !== decision.phase ||
      open.pending.length !== 1 ||
      open.pending[0] !== decision.seat
    )
      throw new Error("Hand decision mismatch");
    return { state, decision };
  }

  function context(hand: Unsettled) {
    const dealer: Seat = hand.replay.dealer === 0 ? "A" : "B";
    return { dealer, honba: hand.replay.honba, tileIds: hand.tileIds };
  }

  function view(hand: Hand, seat: Seat) {
    if ((hand.clock.result && hand.clock.result.kind !== "settled") || hand.kind === "cancelled")
      throw new Error("Hand not available");
    const board =
      hand.kind === "settled"
        ? seatView(hand.result, seat, { dealer: hand.dealer, honba: hand.honba, tileIds: null })
        : seatView(restore(hand).state, seat, context(hand));
    const decision = hand.clock.decision;
    return {
      matchId: hand.clock.matchId,
      handId: hand.handId,
      version: hand.version,
      board,
      decision: decision
        ? {
            receiptId: decision.receiptId,
            openedAt: decision.openedAt,
            deadline: decision.deadline,
            phase: decision.phase,
            seat: decision.pending[0],
          }
        : null,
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
    const active = hand.kind === "playing" ? restore(hand) : null;
    const decision = active?.decision;
    const step = acceptAction(
      {
        clock: hand.clock,
        version: hand.version,
        at,
        connection,
        accepted: hand.accepted,
        allowedActions: decision?.allowedActions ?? [],
        ownedTileIds: decision?.ownedTileIds ?? [],
      },
      input,
    );
    if (step.kind === "ended") await stop(hand, step.clock);
    if (step.kind !== "accepted" && step.kind !== "timeout") return step.kind;
    if (hand.kind !== "playing" || !active) throw new Error("Missing hand decision");
    return apply(hand, active.state, step, at);
  }

  async function presence(
    hand: Hand,
    at: number,
    connection: ReceiptContext["connection"],
    type: "disconnect" | "reconnect",
  ): Promise<"accepted" | "ignored" | "held" | "ended"> {
    if (hand.clock.result || hand.kind === "cancelled") return "ended";
    const event = { ...connection, type, matchId: hand.clock.matchId };
    const step = adjudicate(hand.clock, at, event);
    if (unpresented(hand)) {
      if (step.kind === "ended" && step.clock.result?.kind === "invalid") {
        await stop(hand, step.clock);
        return "ended";
      }
      if (step.kind !== "accepted") return "held";
      if (type === "reconnect") {
        const result = await recover({ ...hand, clock: step.clock });
        return result === "opened" ? "accepted" : "held";
      }
      // 未提示中でも切断を取りこぼすと、双方不在が片側の敗北に変わる。
      await store.save({ ...hand, clock: step.clock });
      return "held";
    }
    if (step.kind === "timeout") {
      if (hand.kind !== "playing") throw new Error("Missing hand decision");
      const result = await apply(hand, restore(hand).state, step, at, event);
      return result === "timeout" ? "ignored" : result;
    }
    if (step.kind === "ended") await stop(hand, step.clock);
    if (step.kind === "accepted") await store.save({ ...hand, clock: step.clock });
    return step.kind;
  }

  async function alarm(hand: Hand, at: number) {
    const step = adjudicate(hand.clock, at, { type: "alarm" });
    if (unpresented(hand) && step.clock.result?.kind !== "invalid") return "held";
    if (step.kind === "ended") await stop(hand, step.clock);
    if (step.kind !== "timeout") return step.kind;
    if (hand.kind !== "playing") throw new Error("Missing hand decision");
    return apply(hand, restore(hand).state, step, at);
  }

  async function apply(
    hand: Unsettled,
    state: RoundState,
    step: Extract<ReceiptStep, { kind: "accepted" | "timeout" }>,
    at: number,
    event: ClockEvent = { type: "alarm" },
  ) {
    const action =
      step.kind === "accepted"
        ? toReplayAction(step.receipt, hand.tileIds)
        : timeoutAction(state, hand.tileIds, step.expired, chooseRandom);
    // 期限切れの判断だけを閉じた状態で、残る切断期限と接続通知を入口時刻で再裁定する。
    const next = step.kind === "timeout" ? adjudicate(step.clock, at, event) : step;
    const result = await commit(
      {
        ...hand,
        version: hand.version + 1,
        clock: next.clock,
        accepted: step.kind === "accepted" ? [...hand.accepted, step.receipt] : hand.accepted,
        replay: { ...hand.replay, actions: [...hand.replay.actions, action] },
      },
      event.type === "reconnect" ? step.clock : next.clock,
      { clock: step.clock, at: step.kind === "timeout" ? step.expired.deadline : at },
    );
    if (result === "held") return result;
    return next.kind === "ignored" ? "timeout" : next.kind;
  }
  return { start, receive, presence, alarm, recover, view, outcome };
}
