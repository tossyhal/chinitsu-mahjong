import type { LobbyCommand, LobbyProps, RoomView } from "./protocol";

export type LobbyContext = Pick<
  LobbyProps,
  | "session"
  | "passkeysAvailable"
  | "keySlots"
  | "room"
  | "preview"
  | "busy"
  | "error"
  | "statistics"
> &
  Partial<Pick<LobbyProps, "connected">>;
type ConfirmationOwner = {
  key: object;
  session: NonNullable<LobbyContext["session"]>;
  nickname: string;
  registered: boolean | undefined;
};
type PasskeyConfirmation = ConfirmationOwner &
  (
    | { type: "registerPasskey" | "loginPasskey" }
    | { type: "addPasskey"; managementKey: object }
    | { type: "removePasskey"; managementKey: object; slot: number }
  );
export type ManagedPasskeyConfirmation = Extract<
  PasskeyConfirmation,
  { type: "addPasskey" | "removePasskey" }
>;
type PasskeyManagement = {
  key: object;
  session: NonNullable<LobbyContext["session"]>;
  nickname: string;
  slots: readonly number[];
  source: readonly number[];
  busy: boolean;
  connected: boolean | undefined;
};
type DeleteAccountConfirmation = ConfirmationOwner & {
  type: "deleteAccount";
  sessionId: string | undefined;
  connected: LobbyContext["connected"];
  passkeysAvailable: LobbyContext["passkeysAvailable"];
  error: string;
};
type Confirmation =
  | { type: "ready" | "leave"; roomKey: string }
  | PasskeyConfirmation
  | DeleteAccountConfirmation;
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
  management: PasskeyManagement | null;
};
export type LobbyEvent =
  | { type: "sync" }
  | { type: "failed" }
  | { type: "cancel" }
  | { type: "openRename" }
  | { type: "editRename"; nickname: string }
  | { type: "registerInstead"; key: object }
  | { type: "confirmPasskey"; key: object }
  | { type: "cancelPasskey"; key: object }
  | { type: "confirmDelete"; key: object }
  | { type: "cancelDelete"; key: object }
  | {
      type: "managePasskey";
      key: object;
      command: { type: "addPasskey" | "closePasskeys" } | { type: "removePasskey"; slot: number };
    }
  | { type: "confirm"; key: string }
  | { type: "request"; command: LobbyCommand; key?: string };

export const initialInteraction: LobbyState = {
  pending: null,
  confirmation: null,
  rename: null,
  management: null,
};

const segmenter =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("ja", { granularity: "grapheme" })
    : undefined;

export function validNickname(name: string): boolean {
  if (!/[^\p{White_Space}\p{Default_Ignorable_Code_Point}\p{Mark}]/u.test(name)) return false;
  if (/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]|(?!\p{Join_Control})\p{Cf}/u.test(name)) return false;
  // Non-ASCII grapheme counts are left to the server when segmentation is unavailable.
  if (!segmenter) return !/^[\x20-\x7e]{13,}$/.test(name);
  let count = 0;
  for (const _ of segmenter.segment(name)) {
    if (++count > 12) return false;
  }
  return true;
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
  return JSON.stringify([context.session, context.room, context.preview, context.keySlots]);
}

function canReady(room: RoomView): boolean {
  return room.status === "waiting" && room.names.B !== null && !room.ready[room.seat];
}

function isOwnedConfirmation(
  confirmation: Confirmation | null,
): confirmation is PasskeyConfirmation | DeleteAccountConfirmation {
  return confirmation !== null && "key" in confirmation;
}

function canUseAccount(context: LobbyContext): boolean {
  return !context.room && !context.preview && context.statistics.status === "closed";
}

function canUsePasskeys(context: LobbyContext): boolean {
  return context.passkeysAvailable === true && canUseAccount(context);
}

function sameConfirmationContext(
  confirmation: PasskeyConfirmation | DeleteAccountConfirmation,
  context: LobbyContext,
): boolean {
  if (confirmation.type !== "deleteAccount") return canUsePasskeys(context);
  return (
    canUseAccount(context) &&
    context.session?.sessionId === confirmation.sessionId &&
    context.connected === confirmation.connected &&
    context.passkeysAvailable === confirmation.passkeysAvailable &&
    context.error === confirmation.error
  );
}

function confirmationOwner(session: ConfirmationOwner["session"]): ConfirmationOwner {
  return { key: {}, session, nickname: session.nickname, registered: session.registered };
}

function passkeyConfirmation(
  type: "registerPasskey" | "loginPasskey",
  session: ConfirmationOwner["session"],
): PasskeyConfirmation {
  return { type, ...confirmationOwner(session) };
}

export function transition(
  state: LobbyState,
  event: LobbyEvent,
  context: LobbyContext,
): { state: LobbyState; effect?: LobbyCommand } {
  const slots = canUsePasskeys(context) && context.session?.registered ? context.keySlots : null;
  const management = state.management;
  if (
    (slots &&
      (!management ||
        management.session !== context.session ||
        management.nickname !== context.session?.nickname ||
        management.source !== slots ||
        management.slots.length !== slots.length ||
        management.slots.some((slot, index) => slot !== slots[index]) ||
        management.busy !== context.busy ||
        management.connected !== context.connected)) ||
    (!slots && management)
  ) {
    state = {
      ...state,
      management:
        slots && context.session
          ? {
              key: {},
              session: context.session,
              nickname: context.session.nickname,
              slots: [...slots],
              source: slots,
              busy: context.busy,
              connected: context.connected,
            }
          : null,
      confirmation: null,
      rename: slots ? null : state.rename,
    };
    if (event.type !== "sync" && event.type !== "failed") return { state };
  }
  const confirmation = state.confirmation;
  if (
    isOwnedConfirmation(confirmation) &&
    (!sameConfirmationContext(confirmation, context) ||
      context.busy ||
      context.session !== confirmation.session ||
      context.session.nickname !== confirmation.nickname ||
      context.session.registered !== confirmation.registered ||
      ("managementKey" in confirmation && confirmation.managementKey !== state.management?.key))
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
      isOwnedConfirmation(state.confirmation) ||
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
  if (event.type === "cancelPasskey" || event.type === "cancelDelete") {
    if (
      !isOwnedConfirmation(state.confirmation) ||
      (state.confirmation.type === "deleteAccount") !== (event.type === "cancelDelete") ||
      state.confirmation.key !== event.key
    )
      return { state };
    return { state: { ...state, confirmation: null } };
  }
  if (state.management && event.type !== "managePasskey" && event.type !== "confirmPasskey")
    return { state };
  if (
    isOwnedConfirmation(state.confirmation) &&
    event.type !== "confirmPasskey" &&
    event.type !== "confirmDelete" &&
    event.type !== "registerInstead"
  )
    return { state };
  if (event.type === "registerInstead") {
    if (
      !isOwnedConfirmation(state.confirmation) ||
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
    if (
      !isOwnedConfirmation(state.confirmation) ||
      state.confirmation.type === "deleteAccount" ||
      state.confirmation.key !== event.key
    ) {
      return { state };
    }
    command =
      state.confirmation.type === "removePasskey"
        ? { type: "removePasskey", slot: state.confirmation.slot }
        : { type: state.confirmation.type };
  } else if (event.type === "confirmDelete") {
    if (
      state.confirmation?.type !== "deleteAccount" ||
      state.confirmation.key !== event.key ||
      (state.confirmation.registered && context.passkeysAvailable !== true)
    )
      return { state };
    command = { type: "deleteAccount" };
  } else if (event.type === "managePasskey") {
    const current = state.management;
    if (!current || current.key !== event.key || state.confirmation) return { state };
    if (event.command.type === "addPasskey") {
      if (current.slots.length < 1 || current.slots.length >= 8) return { state };
      return {
        state: {
          ...state,
          confirmation: {
            type: "addPasskey",
            managementKey: current.key,
            ...confirmationOwner(current.session),
          },
        },
      };
    }
    if (event.command.type === "removePasskey") {
      const { slot } = event.command;
      if (current.slots.length <= 1 || !Number.isSafeInteger(slot) || !current.slots.includes(slot))
        return { state };
      return {
        state: {
          ...state,
          confirmation: {
            type: "removePasskey",
            slot,
            managementKey: current.key,
            ...confirmationOwner(current.session),
          },
        },
      };
    }
    command = event.command;
  } else if (event.type === "confirm") {
    const room = context.room;
    const confirmation = state.confirmation;
    if (
      !context.session ||
      !room ||
      room.status !== "waiting" ||
      !confirmation ||
      isOwnedConfirmation(confirmation) ||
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
      case "deleteAccount":
        if (canUseAccount(context) && context.session) {
          return {
            state: {
              ...state,
              confirmation: {
                type: "deleteAccount",
                ...confirmationOwner(context.session),
                sessionId: context.session.sessionId,
                connected: context.connected,
                passkeysAvailable: context.passkeysAvailable,
                error: context.error,
              },
            },
          };
        }
        break;
      case "listPasskeys":
        if (canUsePasskeys(context) && context.session?.registered && !context.keySlots) {
          command = request;
        }
        break;
      case "closePasskeys":
      case "addPasskey":
      case "removePasskey":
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
