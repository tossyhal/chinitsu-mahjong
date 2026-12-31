import type { Seat } from "./deadlines.ts";
import type { Hand } from "./hand-model.ts";

export function deliveryTarget(before: Hand, hand: Hand): Seat | "all" | null {
  if (
    !hand.clock.result &&
    hand.handId === before.handId &&
    hand.clock.lastReceiptId === before.clock.lastReceiptId &&
    hand.accepted.length > before.accepted.length
  ) {
    return hand.kind === "draw_pending" ? hand.accepted.at(-1)!.seat : "all";
  }
  if (hand.clock.result?.kind === "settled" && !before.clock.result) return "all";
  return null;
}
