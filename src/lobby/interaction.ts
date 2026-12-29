import type { LobbyCommand, LobbyProps, RoomView } from "./protocol";

export type LobbyContext = Pick<
  LobbyProps,
  "session" | "passkeysAvailable" | "room" | "preview" | "busy" | "error" | "statistics"
>;
type PasskeyConfirmation = {
  type: "registerPasskey" | "loginPasskey";
  key: object;
  session: NonNullable<LobbyContext["session"]>;
  nickname: string;
  registered: boolean | undefined;
};
type Confirmation = { type: "ready" | "leave"; roomKey: string } | PasskeyConfirmation;
type Pending = { type: LobbyCommand["type"]; snapshot: string; error: string; sawBusy: boolean };
type Rename = {
  key: object;
  session: NonNullable<LobbyContext["session"]>;
  originalNickname: string;
  nickname: string;
  invalid: boolean;
};
export type LobbyState = {
  pending: Pending | null;
  confirmation: Confirmation | null;
  rename: Rename | null;
};
export type LobbyEvent =
  | { type: "sync" }
  | { type: "failed" }
  | { type: "cancel" }
  | { type: "openRename" }
  | { type: "editRename"; nickname: string }
  | { type: "registerInstead"; key: object }
  | { type: "confirmPasskey"; key: object }
  | { type: "confirm"; key: string }
  | { type: "request"; command: LobbyCommand; key?: string };

export const initialInteraction: LobbyState = { pending: null, confirmation: null, rename: null };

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

function isPasskeyConfirmation(
  confirmation: Confirmation | null,
): confirmation is PasskeyConfirmation {
  return confirmation?.type === "registerPasskey" || confirmation?.type === "loginPasskey";
}

function canUsePasskeys(context: LobbyContext): boolean {
  return (
    context.passkeysAvailable === true &&
    !context.room &&
    !context.preview &&
    context.statistics.status === "closed"
  );
}

function passkeyConfirmation(
  type: PasskeyConfirmation["type"],
  session: PasskeyConfirmation["session"],
): PasskeyConfirmation {
  return { type, key: {}, session, nickname: session.nickname, registered: session.registered };
}

export function transition(
  state: LobbyState,
  event: LobbyEvent,
  context: LobbyContext,
): { state: LobbyState; effect?: LobbyCommand } {
  const confirmation = state.confirmation;
  if (
    isPasskeyConfirmation(confirmation) &&
    (!canUsePasskeys(context) ||
      context.busy ||
      context.session !== confirmation.session ||
      context.session.nickname !== confirmation.nickname ||
      context.session.registered !== confirmation.registered)
  ) {
    state = { ...state, confirmation: null };
    if (event.type !== "sync" && event.type !== "failed") return { state };
  }
  const rename = state.rename;
  // 表示名は本人の識別子ではなく、props には本人IDがない。
  if (
    rename &&
    (context.session !== rename.session ||
      context.session.nickname !== rename.originalNickname ||
      context.room ||
      context.preview ||
      context.statistics.status !== "closed")
  ) {
    state = {
      ...state,
      rename: null,
      pending: state.pending?.type === "rename" && !context.busy ? null : state.pending,
    };
    if (event.type !== "sync" && event.type !== "failed") return { state };
  }
  if (event.type === "sync") {
    const confirmation =
      !state.confirmation ||
      isPasskeyConfirmation(state.confirmation) ||
      state.confirmation.roomKey === roomKey(context.room)
        ? state.confirmation
        : null;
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
    return { state: { ...state, pending, confirmation } };
  }
  if (event.type === "failed") return { state: { ...state, pending: null, confirmation: null } };
  if (context.busy || state.pending) return { state };
  if (event.type === "cancel") return { state: { ...state, confirmation: null, rename: null } };
  if (
    isPasskeyConfirmation(state.confirmation) &&
    event.type !== "confirmPasskey" &&
    event.type !== "registerInstead"
  )
    return { state };
  if (event.type === "registerInstead") {
    if (
      !isPasskeyConfirmation(state.confirmation) ||
      state.confirmation.type !== "loginPasskey" ||
      state.confirmation.key !== event.key ||
      !context.session ||
      context.session.registered
    )
      return { state };
    return {
      state: { ...state, confirmation: passkeyConfirmation("registerPasskey", context.session) },
    };
  }
  if (event.type === "openRename") {
    if (
      !context.session ||
      context.room ||
      context.preview ||
      context.statistics.status !== "closed" ||
      state.rename
    )
      return { state };
    return {
      state: {
        ...state,
        confirmation: null,
        rename: {
          key: {},
          session: context.session,
          originalNickname: context.session.nickname,
          nickname: context.session.nickname,
          invalid: false,
        },
      },
    };
  }
  if (event.type === "editRename") {
    if (!state.rename) return { state };
    return {
      state: { ...state, rename: { ...state.rename, nickname: event.nickname, invalid: false } },
    };
  }
  if (state.rename && (event.type !== "request" || event.command.type !== "rename")) {
    return { state };
  }

  let command: LobbyCommand | undefined;
  if (event.type === "confirmPasskey") {
    if (!isPasskeyConfirmation(state.confirmation) || state.confirmation.key !== event.key) {
      return { state };
    }
    command = { type: state.confirmation.type };
  } else if (event.type === "confirm") {
    const room = context.room;
    const confirmation = state.confirmation;
    if (
      !context.session ||
      !room ||
      room.status !== "waiting" ||
      !confirmation ||
      isPasskeyConfirmation(confirmation) ||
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
      case "registerPasskey":
      case "loginPasskey":
        if (!canUsePasskeys(context)) break;
        if (!context.session) {
          if (request.type === "loginPasskey") command = request;
        } else if (request.type === "loginPasskey" || !context.session.registered) {
          return {
            state: {
              ...state,
              confirmation: passkeyConfirmation(request.type, context.session),
            },
          };
        }
        break;
      case "rename":
        if (!state.rename || request.nickname !== state.rename.nickname) break;
        if (!validNickname(request.nickname)) {
          return { state: { ...state, rename: { ...state.rename, invalid: true } } };
        }
        if (request.nickname === state.rename.originalNickname && !context.error) {
          return { state: { ...state, rename: null } };
        }
        command = request;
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
      ...state,
      confirmation: null,
      pending: {
        type: command.type,
        snapshot: snapshot(context),
        error: context.error,
        sawBusy: false,
      },
    },
    effect: command,
  };
}
