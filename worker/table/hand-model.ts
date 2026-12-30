import type { Mode, Replay, RoundState } from "../../engine-wasm/src/bridge.ts";
import type { FinishedResult } from "../accounts/finished.ts";
import type { Clock, Seat } from "./deadlines.ts";
import type { AcceptedReceipt } from "./receipts.ts";

const seats = ["A", "B"] as const;
export type Match = Pick<FinishedResult, "wins" | "chombos"> & { mode: Mode; handNumber: number };
export type Result = Extract<RoundState, { status: "win_settled" | "chombo" | "draw_settled" }>;
export type Hand = {
  handId: string;
  startedAt: number;
  match: Match;
  version: number;
  clock: Clock;
  accepted: readonly AcceptedReceipt[];
  pendingPresence?:
    | { kind: "close"; seat: Seat; generation: number; at: number }
    | { kind: "alarm"; at: number };
} & (
  | { kind: "playing" | "draw_pending"; replay: Replay; tileIds: readonly string[] }
  | { kind: "settled"; settlementId: string; result: Result; dealer: Seat; honba: number }
  | { kind: "cancelled"; points: Replay["points"]; deposits: number }
);
export type EndResult = FinishedResult | Extract<Clock["result"], { kind: "invalid" }>;

// 局面の保存と通知準備は非同期。最後の受付開始は通知と同じ同期トランザクションで
// 記録する。失敗時は未提示のまま残し、未確定の通知を外に出さない。
export type HandStore = {
  load?: () => Hand | null;
  save: (hand: Hand) => Promise<void>;
  resolveDisconnect?: (hand: Hand) => Promise<Hand>;
  prepareOpen: () => Promise<(opened: Hand) => undefined>;
};

export function countRound(match: Match, result: Result): Match {
  const wins = { ...match.wins };
  const chombos = { ...match.chombos };
  const outcome = result.phase.outcome;
  if (outcome.kind === "win") wins[seats[outcome.winner]]++;
  else if (outcome.kind === "chombo") chombos[seats[outcome.offender]]++;
  else for (const offender of outcome.offenders) chombos[seats[offender]]++;
  return { ...match, wins, chombos };
}

export function unpresented(hand: Hand) {
  return !hand.clock.decision && !hand.clock.result && hand.kind !== "cancelled";
}
