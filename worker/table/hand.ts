import type { createRoundEngine, Replay, RoundState } from "../../engine-wasm/src/bridge.ts";
import { adjudicate, type Clock, type Seat } from "./deadlines.ts";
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
  version: number;
  clock: Clock;
  accepted: readonly AcceptedReceipt[];
} & (
  | { kind: "playing" | "draw_pending"; replay: Replay; tileIds: readonly string[] }
  | { kind: "settled"; settlementId: string; result: Result; dealer: Seat; honba: number }
  | { kind: "cancelled"; points: Replay["points"]; deposits: number }
);

type Unsettled = Extract<Hand, { replay: Replay }>;

type Engine = Pick<ReturnType<typeof createRoundEngine>, "run">;

/** 卓がイベントを直列化し、保存に失敗したら次の入力より先に永続状態を再読込する。 */
export function createHandFlow(
  engine: Engine,
  save: (hand: Hand) => Promise<void>,
  now: () => number,
) {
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
    await commit({
      kind: "playing",
      handId,
      version: 0,
      clock,
      accepted: [],
      replay: input,
      tileIds: random.tileIds,
    });
  }

  function stop(hand: Hand, clock: Clock) {
    if (hand.kind === "settled") return save({ ...hand, clock });
    const { points, deposits } = hand.kind === "cancelled" ? hand : hand.replay;
    return save({
      kind: "cancelled",
      handId: hand.handId,
      version: hand.version,
      clock,
      points,
      deposits,
      accepted: [],
    });
  }

  async function commit(hand: Unsettled) {
    const state = replay(hand.replay);
    const { handId, version, clock, accepted, tileIds } = hand;
    if (state.status === "win_settled" || state.status === "chombo") {
      const { dealer, honba } = context(hand);
      await save({
        kind: "settled",
        handId,
        version,
        clock,
        accepted,
        settlementId: handId,
        result: state,
        dealer,
        honba,
      });
      return;
    }
    if (state.status === "draw_pending") {
      await save({ ...hand, kind: "draw_pending" });
      return;
    }
    const decision = roundDecision(state, tileIds);
    if (!decision) throw new Error("Missing hand decision");
    // 保存完了まで新しい時計を開始しない。途中で停止した局面は操作可能にしない。
    await save(hand);
    const next = adjudicate(clock, now(), {
      type: "offer",
      matchId: clock.matchId,
      handId,
      version,
      receiptId: clock.lastReceiptId + 1,
      phase: decision.phase,
      seat: decision.seat,
    });
    if (next.kind === "ended") return stop(hand, next.clock);
    if (next.kind !== "accepted") throw new Error("Cannot open decision");
    await save({ ...hand, clock: next.clock });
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
    if (hand.clock.result || hand.kind === "cancelled") throw new Error("Hand not available");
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
    const active = hand.kind === "playing" ? restore(hand) : null;
    const decision = active?.decision;
    const step = acceptAction(
      {
        clock: hand.clock,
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
    return apply(hand, active.state, step);
  }

  async function alarm(hand: Hand, at: number) {
    const step = adjudicate(hand.clock, at, { type: "alarm" });
    if (step.kind === "ended") await stop(hand, step.clock);
    if (step.kind !== "timeout") return step.kind;
    if (hand.kind !== "playing") throw new Error("Missing hand decision");
    return apply(hand, restore(hand).state, step);
  }

  async function apply(
    hand: Unsettled,
    state: RoundState,
    step: Extract<ReceiptStep, { kind: "accepted" | "timeout" }>,
  ) {
    const action =
      step.kind === "accepted"
        ? toReplayAction(step.receipt, hand.tileIds)
        : timeoutAction(state, hand.tileIds, step.expired, chooseRandom);
    await commit({
      ...hand,
      version: hand.version + 1,
      clock: step.clock,
      accepted: step.kind === "accepted" ? [...hand.accepted, step.receipt] : hand.accepted,
      replay: { ...hand.replay, actions: [...hand.replay.actions, action] },
    });
    return step.kind;
  }
  return { start, receive, alarm, view };
}
