import type { BoardSnapshot, Seat } from "../board/protocol";

type Totals = Readonly<Record<Seat, number>>;

export type MatchResult = {
  kind: "surrender" | "disconnect" | "settled";
  loser: Seat | null;
  at: number;
  points: Totals;
  wins: Totals;
  chombos: Totals;
  durationMs: number;
};

export type FinishedMatch = {
  seat: Seat;
  result: MatchResult;
  status: "pending" | "recorded";
  settlement?: BoardSnapshot;
};

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function integer(value: unknown, min: number): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

function totals(value: unknown, min: number): boolean {
  return object(value) && integer(value.A, min) && integer(value.B, min);
}

export function sameMatchResult(first: MatchResult, second: MatchResult): boolean {
  return (
    first.kind === second.kind &&
    first.loser === second.loser &&
    first.at === second.at &&
    first.durationMs === second.durationMs &&
    first.points.A === second.points.A &&
    first.points.B === second.points.B &&
    first.wins.A === second.wins.A &&
    first.wins.B === second.wins.B &&
    first.chombos.A === second.chombos.A &&
    first.chombos.B === second.chombos.B
  );
}

export function isMatchResult(value: unknown): value is MatchResult {
  if (!object(value)) return false;
  return (
    (value.kind === "settled" || value.kind === "surrender" || value.kind === "disconnect") &&
    (value.loser === "A" ||
      value.loser === "B" ||
      (value.kind === "settled" && value.loser === null)) &&
    integer(value.at, 0) &&
    totals(value.points, Number.MIN_SAFE_INTEGER) &&
    totals(value.wins, 0) &&
    totals(value.chombos, 0) &&
    integer(value.durationMs, 0)
  );
}
