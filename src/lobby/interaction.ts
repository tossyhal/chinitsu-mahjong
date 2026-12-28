import type { LobbyCommand, LobbyProps, RoomView } from "./protocol";

export type LobbyContext = Pick<LobbyProps, "session" | "room" | "preview" | "busy" | "error">;
type Confirmation = { type: "ready" | "leave"; roomKey: string };
type Pending = { snapshot: string; error: string; sawBusy: boolean };
export type LobbyState = { pending: Pending | null; confirmation: Confirmation | null };
export type LobbyEvent =
  | { type: "sync" }
  | { type: "failed" }
  | { type: "cancel" }
  | { type: "confirm"; key: string }
  | { type: "request"; command: LobbyCommand; key?: string };

export const initialInteraction: LobbyState = { pending: null, confirmation: null };

const segmenter = new Intl.Segmenter("ja", { granularity: "grapheme" });

export function validNickname(name: string): boolean {
  if (!/[^\p{White_Space}\p{Default_Ignorable_Code_Point}\p{Mark}]/u.test(name)) return false;
  if (/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]|(?!\p{Join_Control})\p{Cf}/u.test(name)) return false;
  return Array.from(segmenter.segment(name)).length <= 12;
}

export function roomKey(room: RoomView | null): string {
  return room
    ? JSON.stringify([
        room.roomId,
        room.mode,
        room.status,
        room.revision,
        room.seat,
        room.names,
        room.ready,
      ])
    : "";
}

export function previewKey(preview: LobbyContext["preview"]): string {
  return preview
    ? JSON.stringify([preview.roomId, preview.nickname, preview.expiresAt, preview.mode])
    : "";
}

function snapshot(context: LobbyContext): string {
  return JSON.stringify([context.session, context.room, context.preview]);
}

function canReady(room: RoomView): boolean {
  return room.status === "waiting" && room.names.B !== null && !room.ready[room.seat];
}

export function transition(
  state: LobbyState,
  event: LobbyEvent,
  context: LobbyContext,
): { state: LobbyState; effect?: LobbyCommand } {
  if (event.type === "sync") {
    const confirmation =
      state.confirmation?.roomKey === roomKey(context.room) ? state.confirmation : null;
    let pending = state.pending;
    if (pending && context.busy && !pending.sawBusy) pending = { ...pending, sawBusy: true };
    if (
      pending &&
      !context.busy &&
      (pending.sawBusy ||
        pending.snapshot !== snapshot(context) ||
        (context.error !== "" && context.error !== pending.error))
    ) {
      pending = null;
    }
    return { state: { pending, confirmation } };
  }
  if (event.type === "failed") return { state: { pending: null, confirmation: null } };
  if (context.busy || state.pending) return { state };
  if (event.type === "cancel") return { state: { ...state, confirmation: null } };

  let command: LobbyCommand | undefined;
  if (event.type === "confirm") {
    const room = context.room;
    const confirmation = state.confirmation;
    if (
      !context.session ||
      !room ||
      room.status !== "waiting" ||
      !confirmation ||
      event.key !== roomKey(room) ||
      confirmation.roomKey !== event.key ||
      (confirmation.type === "ready" && !canReady(room))
    ) {
      return { state: { ...state, confirmation: null } };
    }
    command = { type: confirmation.type };
  } else {
    const request = event.command;
    const room = context.room;
    switch (request.type) {
      case "guest":
        if (!context.session && validNickname(request.nickname)) command = request;
        break;
      case "create":
        if (context.session && !room && !context.preview) command = request;
        break;
      case "preview":
        if (context.session && !room && !context.preview && /^[0-9]{6}$/.test(request.code)) {
          command = request;
        }
        break;
      case "join":
      case "cancelPreview":
        if (
          context.session &&
          !room &&
          context.preview &&
          event.key === previewKey(context.preview)
        ) {
          command = request;
        }
        break;
      case "ready":
      case "leave":
        if (
          context.session &&
          room &&
          room.status === "waiting" &&
          event.key === roomKey(room) &&
          (request.type !== "ready" || canReady(room))
        ) {
          return { state: { ...state, confirmation: { type: request.type, roomKey: event.key } } };
        }
        break;
      case "refresh":
        if (context.session && room && event.key === roomKey(room)) command = request;
        break;
    }
  }
  if (!command) return { state };
  if (command.type === "cancelPreview") {
    return { state: { ...state, confirmation: null }, effect: command };
  }
  return {
    state: {
      confirmation: null,
      pending: { snapshot: snapshot(context), error: context.error, sawBusy: false },
    },
    effect: command,
  };
}
