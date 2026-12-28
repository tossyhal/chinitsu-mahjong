import type { SurrenderInput } from "./protocol";

export type SurrenderContext = SurrenderInput & {
  generation: number | null;
  viewKey: string;
  connected: boolean;
};

export type SurrenderState = {
  key: string | null;
  connected: boolean;
  phase: "idle" | "confirm" | "sent";
};

export type SurrenderEvent =
  | { type: "sync" }
  | { type: "open" | "cancel" | "confirm"; key: string };

export const initialSurrender: SurrenderState = { key: null, connected: false, phase: "idle" };

export function surrenderKey(context: SurrenderContext): string {
  return JSON.stringify([
    context.matchId,
    context.handId,
    context.version,
    context.generation,
    context.viewKey,
  ]);
}

export function surrenderTransition(
  previous: SurrenderState,
  event: SurrenderEvent,
  context: SurrenderContext,
): { state: SurrenderState; effect?: SurrenderInput } {
  const key = surrenderKey(context);
  const connected = context.connected && context.generation !== null;
  const state: SurrenderState = {
    key,
    connected,
    phase: key !== previous.key || !connected || !previous.connected ? "idle" : previous.phase,
  };
  if (event.type === "sync" || event.key !== key || !connected || state.phase === "sent")
    return { state };
  if (event.type === "open") return { state: { ...state, phase: "confirm" } };
  if (event.type === "cancel") return { state: { ...state, phase: "idle" } };
  if (state.phase !== "confirm") return { state };
  return {
    state: { ...state, phase: "sent" },
    effect: { matchId: context.matchId, handId: context.handId, version: context.version },
  };
}
