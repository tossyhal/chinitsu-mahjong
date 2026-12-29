import { createBoardChannel, type BoardChannelState } from "./board/channel";
import type { ConfirmedInput, SurrenderInput } from "./board/protocol";
import type { GameMode, Invitation, LobbyCommand, RoomPreview, RoomView } from "./lobby/protocol";
import { isStatistics, type StatisticsState } from "./lobby/statistics";
import { passkeysAvailable, usePasskey } from "./passkeys";
import { isMatchResult, sameMatchResult, type FinishedMatch } from "./result/protocol";
import {
  createRematch,
  isRoomId,
  readOffer,
  type RematchView,
  type RematchChoice,
} from "./result/rematch-state";

export type State = {
  session: {
    nickname: string;
    nicknameVersion: number;
    sessionId: string;
    registered?: boolean;
  } | null;
  room: RoomView | null;
  invitation: Invitation | null;
  preview: RoomPreview | null;
  busy: boolean;
  error: string;
  board: BoardChannelState;
  ended: string | null;
  finished: FinishedMatch | null;
  rematch: RematchView | null;
  statistics: StatisticsState;
  keySlots: readonly number[] | null;
};

type ClientCommand = LobbyCommand | { type: "requestDeletion" };
type Invite = { token: string } | { code: string };
const tokenPattern = /^[0-9a-f]{64}$/;
const codePattern = /^\d{6}$/;
const offline = "通信できませんでした。接続を確認して更新してください。";
declare const __CHINITSU_BETA__: boolean;
export const guestBeta = typeof __CHINITSU_BETA__ !== "undefined" && __CHINITSU_BETA__;

function apiPath(path: `/api/${string}`) {
  return guestBeta ? path.replace("/api/", "/api/beta/") : path;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const connectionKey = guestBeta ? "chinitsu:beta:connection" : "chinitsu:connection";

function rememberConnection(room?: RoomView, generation?: number | null) {
  try {
    if (room && generation && isRoomId(room.roomId)) {
      const { roomId, seat } = room;
      sessionStorage.setItem(connectionKey, JSON.stringify({ roomId, seat, generation }));
    } else sessionStorage.removeItem(connectionKey);
  } catch {
    // ブラウザが保存を拒否しても、現在の接続は使える。
  }
}

function previousGeneration(room: RoomView) {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(connectionKey) ?? "null");
    if (
      object(saved) &&
      saved.roomId === room.roomId &&
      saved.seat === room.seat &&
      typeof saved.generation === "number" &&
      Number.isSafeInteger(saved.generation) &&
      saved.generation > 0
    )
      return saved.generation;
  } catch {
    // 保存不可や破損時には世代を推測しない。
  }
  return null;
}

function readSession(data: Record<string, unknown>) {
  const { nickname, nicknameVersion, sessionId } = data;
  if (
    typeof nickname !== "string" ||
    typeof sessionId !== "string" ||
    typeof nicknameVersion !== "number" ||
    !Number.isSafeInteger(nicknameVersion) ||
    nicknameVersion < 0
  )
    throw new Error();
  return {
    nickname,
    nicknameVersion,
    sessionId,
    ...(data.registered === true && { registered: true }),
  };
}

function isGameMode(value: unknown): value is GameMode {
  return value === "deathmatch" || value === "east" || value === "half";
}

function isRoom(value: unknown): value is Omit<RoomView, "mode"> & { mode?: GameMode } {
  return (
    object(value) &&
    typeof value.roomId === "string" &&
    (value.mode === undefined || isGameMode(value.mode)) &&
    (value.status === "waiting" ||
      value.status === "starting" ||
      value.status === "deleted" ||
      value.status === "expired") &&
    Number.isSafeInteger(value.expiresAt) &&
    Number.isSafeInteger(value.revision) &&
    (value.seat === "A" || value.seat === "B") &&
    object(value.names) &&
    typeof value.names.A === "string" &&
    (value.names.B === null || typeof value.names.B === "string") &&
    object(value.ready) &&
    typeof value.ready.A === "boolean" &&
    typeof value.ready.B === "boolean"
  );
}

function roomFrom(value: unknown): RoomView | null {
  if (!isRoom(value)) return null;
  return { ...value, mode: value.mode ?? "deathmatch" };
}

// 準備だけでは版が進まない。同じ版で準備済みから未準備に戻る応答も古い。
function stale(current: RoomView, next: RoomView) {
  return (
    next.mode !== current.mode ||
    next.revision < current.revision ||
    (current.status === "starting" && next.status === "waiting") ||
    (next.revision === current.revision &&
      ((current.ready.A && !next.ready.A) || (current.ready.B && !next.ready.B)))
  );
}

function invalidEnding(result: unknown, releaseUnconfirmed = false) {
  if (!object(result) || result.kind !== "invalid") return null;
  let reason = "対戦を続行できないため無効試合です。";
  if (result.reason === "serviceFailure") {
    if (typeof result.at !== "number" || !Number.isSafeInteger(result.at) || result.at < 0)
      return null;
    reason = "サービス障害で対戦を続けられなかったため無効試合です。";
  } else if (result.reason === "bothMissing") reason = "双方の切断が10秒続いたため無効試合です。";
  if (releaseUnconfirmed)
    return `${reason}戦績には反映されません。席の解放を確認できていないため、新しい対戦を始められない場合があります。少し待ってから画面を更新してください。`;
  return result.reason === "serviceFailure" ? `${reason}戦績には反映されません。` : reason;
}

async function post(
  path: `/api/${string}`,
  body: object,
  signal: AbortSignal,
  cache?: RequestCache,
  turnstileToken?: string,
) {
  const response = await fetch(apiPath(path), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Chinitsu": "1",
      ...(turnstileToken && { "X-Chinitsu-Turnstile": turnstileToken }),
    },
    body: JSON.stringify(body),
    redirect: "error",
    signal,
    cache,
  });
  if (!response.ok) throw response;
  const data: unknown = await response.json();
  if (!object(data)) throw new Error();
  return data;
}

export function createClient(onState: (state: State) => void) {
  let started = false;
  let disposed = false;
  let request: {
    controller: AbortController;
    type: ClientCommand["type"];
    previewing?: boolean;
  } | null = null;
  let statisticsRequest: AbortController | null = null;
  let rematch: ReturnType<typeof createRematch> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let startupRetry: ReturnType<typeof setTimeout> | undefined;
  let generation: number | null = null;
  let connectionId: string | null = null;
  let invite: Invite | null = null;
  let pendingInvite: Invite | null = null;
  const usedGuestTokens = new Set<string>();
  let socket: WebSocket | null = null;
  let channel = createBoardChannel(onBoard);
  let state: State = {
    session: null,
    room: null,
    invitation: null,
    preview: null,
    busy: false,
    error: "",
    board: channel.state,
    ended: null,
    finished: null,
    rematch: null,
    statistics: { status: "closed" },
    keySlots: null,
  };
  function protectedView() {
    return (
      !!state.room ||
      !!state.finished ||
      !!state.rematch ||
      state.board.connection === "replaced" ||
      state.board.connection === "rejected"
    );
  }

  function update(change: Partial<State>) {
    if (disposed) return;
    state = { ...state, ...change };
    if (protectedView()) pendingInvite = null;
    onState(state);
  }

  function cancelRequest() {
    request?.controller.abort();
    request = null;
  }

  function cancelStatistics() {
    statisticsRequest?.abort();
    statisticsRequest = null;
  }

  function closeStatistics() {
    cancelStatistics();
    if (state.statistics.status !== "closed") update({ statistics: { status: "closed" } });
  }

  function disconnect() {
    clearTimeout(retry);
    const previous = socket;
    socket = null;
    connectionId = null;
    generation = null;
    channel.dispose();
    previous?.close();
  }

  function reset(change: Partial<State> = {}) {
    if (!change.room) rememberConnection();
    rematch?.dispose();
    rematch = undefined;
    cancelStatistics();
    disconnect();
    channel = createBoardChannel(onBoard);
    invite = null;
    update({
      room: null,
      invitation: null,
      preview: null,
      board: channel.state,
      ended: null,
      finished: null,
      rematch: null,
      statistics: { status: "closed" },
      keySlots: null,
      ...change,
    });
  }

  function offerRematch(roomId: string, initial?: RematchView) {
    const session = state.session;
    if (!session || !isRoomId(roomId)) return;
    const seat = state.finished?.seat;
    rematch = createRematch(
      roomId,
      {
        send: (choice, signal) =>
          post(
            "/api/room",
            {
              type: "rematch",
              roomId,
              sessionId: session.sessionId,
              choice,
            },
            signal,
            "no-store",
          ),
        show: (view, busy, error) => update({ rematch: view, busy, error }),
        leave: () => reset({ busy: false, error: "" }),
        unauthorized: () =>
          reset({
            session: null,
            busy: false,
            error: "セッションが切れました。更新してください。",
          }),
        start(id, value, mode) {
          const room = roomFrom(value);
          if (
            !room ||
            room.roomId !== id ||
            room.status !== "starting" ||
            !room.ready.A ||
            !room.ready.B ||
            (seat && room.seat !== seat) ||
            (mode && room.mode !== mode) ||
            room.names.B === null
          )
            throw new Error();
          const nickname = room.seat === "A" ? room.names.A : room.names.B;
          reset({ room, session: { ...session, nickname }, busy: false, error: "" });
          // 別タブで既に接続していたら、自動照会でその席を奪い返さない。
          connect(0);
        },
      },
      initial,
    );
    rematch.begin();
  }

  function onBoard(board: BoardChannelState) {
    const { connection } = board;
    if (connection === "disposed") return;
    if (
      connection === "replaced" ||
      (connection === "rejected" && (generation === null || !board.snapshot))
    ) {
      // 退出・退会申請では席の失効通知がHTTP成功より先に届く。
      if (request?.type !== "leave" && request?.type !== "requestDeletion") cancelRequest();
      disconnect();
      update({
        board,
        invitation: null,
        busy: !!request,
        error: "接続が無効になりました。この端末で再開するには更新してください。",
      });
      return;
    }
    if (connection === "connected" && state.room) {
      if (request?.type === "ready" || request?.type === "leave") cancelRequest();
      if (generation !== board.generation) rememberConnection(state.room, board.generation);
      generation = board.generation;
      update({
        board,
        room: { ...state.room, status: "starting" },
        invitation: null,
        busy: !!request,
        error: "",
      });
      return;
    }
    update({ board });
    if (connection === "disconnected" && socket?.readyState === 1) socket.close();
  }

  function connect(previous: number | null, firstRetries = 0) {
    const { session, room } = state;
    if (disposed || !session || !room || socket || state.ended) return;
    clearTimeout(retry);
    generation = null;
    const url = new URL(apiPath("/api/socket"), location.origin);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    let ws: WebSocket;
    try {
      ws = new WebSocket(url.href, [
        "chinitsu-v1",
        `s.${session.sessionId}`,
        `r.${room.roomId}`,
        previous === null ? "open" : previous === 0 ? "first" : `g.${previous}`,
      ]);
    } catch {
      update({ error: offline });
      return;
    }
    socket = ws;
    ws.addEventListener("message", (event) => {
      if (socket !== ws || !state.room || typeof event.data !== "string") return;
      let message: unknown;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!object(message)) return;
      if (message.type === "pending" || message.type === "ended") {
        if (isMatchResult(message.result)) {
          if (
            state.finished?.status === "pending" &&
            !sameMatchResult(state.finished.result, message.result)
          ) {
            update({ error: "対戦結果を確認できません。状況を更新してください。" });
            return;
          }
          if (message.type === "pending" && request?.type === "requestDeletion") return;
          const finished: FinishedMatch = {
            seat: room.seat,
            result: message.result,
            status: message.type === "pending" ? "pending" : "recorded",
          };
          // 切断前の局間から次局に進んだ可能性がある。受付のない精算は最終局に限る。
          const view = state.board.snapshot;
          const final = message.result.kind === "settled" && view?.decision === null;
          const snapshot =
            state.finished?.settlement ?? (generation !== null || final ? view : null);
          if (
            snapshot?.board.status === "win_settled" ||
            snapshot?.board.status === "draw_settled" ||
            snapshot?.board.status === "chombo"
          )
            finished.settlement = snapshot;
          cancelRequest();
          if (message.type === "pending") {
            channel.clearPending();
            update({ finished, busy: false, error: "" });
          } else {
            reset({ finished, busy: false, error: "" });
            offerRematch(room.roomId);
          }
        } else if (message.type === "ended" && state.finished?.status !== "pending") {
          const ended = invalidEnding(message.result, message.releaseUnconfirmed === true);
          if (ended) {
            cancelRequest();
            reset({ ended, busy: false, error: "" });
          }
        }
        return;
      }
      if (message.type !== "lobby" && message.type !== "snapshot") return;
      const id = message.generation;
      // 盤面チャネルは待機中の世代を知らないため、最初の局面もここで照合する。
      const expected = generation ?? (previous === null ? null : previous + 1);
      if (
        typeof id !== "number" ||
        !Number.isSafeInteger(id) ||
        id < 1 ||
        (expected !== null && id !== expected)
      ) {
        event.stopImmediatePropagation();
        return;
      }
      if (message.type === "snapshot") {
        const view = message.snapshot;
        if (!object(view) || !object(view.board) || view.board.seat !== room.seat)
          event.stopImmediatePropagation();
        return;
      }
      const next = roomFrom(message.room);
      if (
        !next ||
        next.roomId !== room.roomId ||
        next.seat !== room.seat ||
        stale(state.room, next) ||
        state.board.snapshot
      )
        return;
      if (next.status === "expired" || next.status === "deleted") {
        cancelRequest();
        reset({
          busy: false,
          error: next.status === "expired" ? "部屋の期限が切れました。" : "部屋が削除されました。",
        });
        return;
      }
      if (typeof message.connectionId !== "string" || !message.connectionId) {
        ws.close(4000, "resync");
        return;
      }
      if (generation !== id) rememberConnection(next, id);
      generation = id;
      connectionId = message.connectionId;
      update({
        room: next,
        invitation: next.status === "waiting" ? state.invitation : null,
        board: { snapshot: null, generation, connection: "connected" },
        error: "",
      });
    });
    channel.attach(ws);
    ws.addEventListener("close", (event) => {
      if (socket !== ws) return;
      socket = null;
      connectionId = null;
      const last = generation ?? previous;
      if (
        last === null ||
        (generation === null && (firstRetries >= 2 || state.board.connection === "held")) ||
        event.code === 1008 ||
        event.code === 4001
      ) {
        update({ error: offline });
        return;
      }
      const retries = generation === null ? firstRetries + 1 : 0;
      retry = setTimeout(() => connect(last, retries), 1000);
      update({ error: "切断されました。再接続しています。" });
    });
  }

  async function authenticate(type: "registerPasskey" | "loginPasskey") {
    const { session } = state;
    const register = type === "registerPasskey";
    if (
      state.room ||
      state.preview ||
      state.finished ||
      !passkeysAvailable() ||
      (register && (!session || session.registered))
    )
      return;
    closeStatistics();
    request = { controller: new AbortController(), type };
    const { signal } = request.controller;
    update({ busy: true, error: "" });
    const start = {
      type: register ? "register" : "login",
      sessionId: session?.sessionId ?? null,
    } as const;
    let submitted = false;
    try {
      const options = await post("/api/passkey", start, signal, "no-store");
      signal.throwIfAborted();
      const proof = await usePasskey(start.type, options, signal);
      submitted = true;
      const next = readSession(
        await post("/api/passkey", { ...start, ...proof }, signal, "no-store"),
      );
      signal.throwIfAborted();
      if (!next.registered || next.sessionId === start.sessionId) throw new Error();
      update({ session: next, ended: null });
    } catch (error) {
      if (signal.aborted) return;
      const status = error instanceof Response ? error.status : 0;
      const uncertain = submitted && (!status || status >= 500);
      if (status === 401) {
        reset({ session: null, error: "セッションが変わりました。更新してください。" });
        return;
      }
      if (uncertain && session) {
        // 確定後に応答だけを失った場合、失効したセッションで操作を続けない。
        try {
          const current = readSession(
            await post("/api/session", { type: "resume" }, signal, "no-store"),
          );
          if (current.sessionId === start.sessionId) {
            update({ error: "パスキーの手続きが完了しませんでした。もう一度お試しください。" });
            return;
          }
        } catch {
          if (signal.aborted) return;
        }
        reset({
          session: null,
          error: "結果を確認できませんでした。更新し、必要ならパスキーでログインしてください。",
        });
        return;
      }
      if (!uncertain) {
        if (status === 429) update({ error: "少し待ってからもう一度お試しください。" });
        else if (register && submitted && (status === 400 || status === 409))
          update({
            error:
              "登録できませんでした。端末に保存されたパスキーは使えない場合があります。登録状況を確認してください。",
          });
        else if (status === 409)
          update({ error: "着席中、または状態が変わったため手続きできません。更新してください。" });
        else update({ error: "パスキーの手続きを完了できませんでした。" });
        return;
      }
    } finally {
      if (!signal.aborted) {
        request = null;
        update({ busy: false });
      }
    }
    // 未ログイン時の応答消失でも、招待は残して初期表示をやり直す。認証自体は再送しない。
    await run({ type: "refresh" });
    if (!state.session && !state.error)
      update({ error: "ログインを確認できません。もう一度お試しください。" });
  }

  async function manageKeys(command: LobbyCommand) {
    const { session, keySlots } = state;
    if (
      !session?.registered ||
      !passkeysAvailable() ||
      state.room ||
      state.preview ||
      state.finished
    )
      return;
    if (
      command.type === "removePasskey" &&
      (!keySlots?.includes(command.slot) || keySlots.length < 2)
    )
      return;
    if (command.type === "addPasskey" && (!keySlots || keySlots.length >= 8)) return;
    closeStatistics();
    request = { controller: new AbortController(), type: command.type };
    const { signal } = request.controller;
    const send = async (body: object) => {
      const data = await post("/api/passkey", body, signal, "no-store");
      signal.throwIfAborted();
      return data;
    };
    let sessionId = session.sessionId;
    let submitted = false;
    const rotate = (data: unknown) => {
      if (!object(data)) throw new Error();
      const next = readSession(data);
      if (!next.registered || next.sessionId === sessionId) throw new Error();
      sessionId = next.sessionId;
      submitted = false;
      update({ session: next });
    };
    update({ busy: true, error: "" });
    try {
      if (command.type === "addPasskey" || command.type === "removePasskey") {
        const start =
          command.type === "removePasskey"
            ? { type: "remove", sessionId, slot: command.slot }
            : { type: "add", sessionId };
        const proof = await usePasskey("login", await send(start), signal);
        submitted = true;
        const verified = await send({ ...start, ...proof });
        if (command.type === "addPasskey") {
          rotate(verified.session);
          if (!object(verified.options)) throw new Error();
          const addition = await usePasskey("register", verified.options, signal);
          submitted = true;
          rotate(await send({ type: "finishAdd", sessionId, ...addition }));
        } else rotate(verified);
        update({ keySlots: null });
      }
      const { slots } = await send({ type: "list", sessionId });
      if (
        !Array.isArray(slots) ||
        !slots.length ||
        slots.length > 8 ||
        new Set(slots).size !== slots.length ||
        !slots.every((n) => Number.isSafeInteger(n) && n > 0)
      )
        throw new Error();
      update({ keySlots: slots });
    } catch (cause) {
      if (signal.aborted) return;
      const status = cause instanceof Response ? cause.status : 0;
      if (status === 401 || (submitted && (!status || status >= 500))) {
        reset({
          session: null,
          error: "現在の登録状況を確認できません。更新し、必要ならパスキーでログインしてください。",
        });
      } else if (status === 409)
        update({ keySlots: null, error: "状態が変わりました。更新して確認してください。" });
      else if (status === 429) update({ error: "少し待ってからもう一度お試しください。" });
      else if (command.type === "listPasskeys" || !state.keySlots)
        update({ error: "パスキーの一覧を取得できません。もう一度一覧を開いてください。" });
      else update({ error: "パスキーを変更できませんでした。登録状況を確認してください。" });
    } finally {
      if (!signal.aborted) {
        request = null;
        update({ busy: false });
      }
    }
  }

  async function deleteAccount(type: "deleteAccount" | "requestDeletion") {
    const { session, room, preview, finished, keySlots } = state;
    if (!session || preview || keySlots || (session.registered && !passkeysAvailable())) return;
    const pending = type === "requestDeletion";
    if (pending ? !room || finished?.status !== "pending" : room || finished) return;
    closeStatistics();
    const start = pending
      ? { roomId: room?.roomId, sessionId: session.sessionId }
      : { type, sessionId: session.sessionId };
    request = { controller: new AbortController(), type };
    const { signal } = request.controller;
    update({ busy: true, error: "" });
    let submitted = false;
    try {
      const path = pending ? "/api/deletion" : session.registered ? "/api/passkey" : "/api/session";
      let confirmation: object = { confirmed: true };
      if (session.registered) {
        const options = await post(path, start, signal, "no-store");
        signal.throwIfAborted();
        confirmation = await usePasskey("login", options, signal);
      }
      signal.throwIfAborted();
      submitted = true;
      const result = await post(path, { ...start, ...confirmation }, signal, "no-store");
      signal.throwIfAborted();
      if ((pending ? result.pending : result.deleted) !== true) throw new Error();
      reset({
        session: null,
        error: "",
        ended: pending
          ? "削除の申請を受け付けました。戦績の反映後にアカウントを削除します。"
          : "アカウントを削除しました。",
      });
    } catch (cause) {
      if (signal.aborted) return;
      const status = cause instanceof Response ? cause.status : 0;
      if (status === 401 || (submitted && (!status || status >= 500)))
        reset({ session: null, error: "削除結果を確認できません。画面を更新してください。" });
      else if (status === 409)
        update({
          error: pending
            ? "状況を更新してください。戦績に反映済みの場合はロビーの設定から削除できます。"
            : "着席中か、状態が変わったため削除できません。画面を更新してください。",
        });
      else if (status === 429) update({ error: "少し待ってからもう一度お試しください。" });
      else update({ error: "アカウントの削除を完了できませんでした。" });
    } finally {
      if (!signal.aborted) {
        request = null;
        update({ busy: false });
      }
    }
  }

  async function run(
    command: ClientCommand,
    startupAttempt?: number,
    firstOnly = false,
    turnstileToken?: string,
  ): Promise<void> {
    try {
      await execute(command, startupAttempt, firstOnly, turnstileToken);
    } finally {
      await openPendingInvite();
    }
  }

  async function execute(
    command: ClientCommand,
    startupAttempt?: number,
    firstOnly = false,
    turnstileToken?: string,
  ): Promise<void> {
    if (disposed || state.busy) return;
    clearTimeout(startupRetry);
    const { type } = command;
    const { room, preview, session } = state;
    if (rematch) {
      if (type === "refresh") await rematch.respond("status");
      return;
    }
    if (type === "requestDeletion" || type === "deleteAccount") return deleteAccount(type);
    if (state.finished?.status === "pending" && type !== "refresh") return;
    if (type === "closePasskeys") {
      update({ keySlots: null, error: "" });
      return;
    }
    if (type === "listPasskeys" || type === "addPasskey" || type === "removePasskey")
      return manageKeys(command);
    if (state.keySlots) update({ keySlots: null });
    if (type === "registerPasskey" || type === "loginPasskey") return authenticate(type);
    if (type === "cancelPreview") {
      invite = null;
      update({ preview: null, error: "" });
      return;
    }
    if (type === "guest" && session) return;
    if (type === "rename" && (!session || room || preview || state.finished)) return;
    if (!session && type !== "guest" && type !== "refresh") return;
    if (room && (type === "create" || type === "preview" || type === "join")) return;
    let checkingSeat = startupAttempt !== undefined;
    let retried = startupAttempt !== undefined && startupAttempt > 0;
    let target: object = type === "refresh" && room ? { roomId: room.roomId } : {};
    if (type === "create" && command.mode !== undefined) target = { mode: command.mode };
    if (type === "ready" || type === "leave") {
      if (room?.status !== "waiting" || state.board.connection !== "connected" || !connectionId)
        return;
      if (type === "ready" && room.ready[room.seat]) return;
      target = { roomId: room.roomId, revision: room.revision, connectionId };
    } else if (type === "join") {
      if (!preview || !invite) return;
      target = { roomId: preview.roomId, invite };
    } else if (type === "preview") {
      invite = null;
      update({ preview: null });
      if (!codePattern.test(command.code)) {
        update({ error: "招待コードを6桁で入力してください。" });
        return;
      }
      invite = { code: command.code };
    }
    closeStatistics();
    request = { controller: new AbortController(), type };
    const { signal } = request.controller;
    update({ busy: true, error: "" });
    let creatingGuest = false;
    try {
      let sessionId = session?.sessionId;
      if (type === "rename" && session) {
        const body = {
          type,
          sessionId,
          nickname: command.nickname,
          nicknameVersion: session.nicknameVersion,
        };
        const updated = readSession(await post("/api/session", body, signal));
        signal.throwIfAborted();
        if (
          updated.sessionId !== sessionId ||
          updated.nickname !== command.nickname ||
          (updated.nickname !== session.nickname &&
            updated.nicknameVersion <= session.nicknameVersion)
        )
          throw new Error();
        update({ session: updated });
        return;
      }
      if (!sessionId) {
        const body = type === "guest" ? command : { type: "resume" };
        creatingGuest = type === "guest";
        if (creatingGuest && turnstileToken) {
          if (usedGuestTokens.has(turnstileToken)) {
            update({ error: "安全確認をもう一度行ってください。" });
            return;
          }
          usedGuestTokens.add(turnstileToken);
        }
        const guest = readSession(
          await post(
            "/api/session",
            body,
            signal,
            undefined,
            creatingGuest ? turnstileToken : undefined,
          ),
        );
        usedGuestTokens.clear();
        creatingGuest = false;
        signal.throwIfAborted();
        sessionId = guest.sessionId;
        update({ session: guest, ended: null });
        if (type === "guest" && !invite) return;
      }
      const sendRoom = () => post("/api/room", { type, sessionId, ...target }, signal);
      const loadRoom = async () => {
        try {
          return await sendRoom();
        } catch (cause) {
          // 席なし照会と再戦成立の競合。状態変更は再送しない。
          if (
            type === "refresh" &&
            cause instanceof Response &&
            cause.status === 409 &&
            !signal.aborted
          ) {
            retried = true;
            return sendRoom();
          }
          throw cause;
        }
      };
      // 招待URLからの再開でも、認証方法を問わず本人の席への復帰を優先する。
      const existing = invite && type === "refresh" && !preview ? await loadRoom() : null;
      signal.throwIfAborted();
      if (invite && (type === "preview" || type === "guest" || existing?.room === null)) {
        checkingSeat = false;
        if (pendingInvite) return;
        if (request) request.previewing = true;
        const data = await post("/api/room", { type: "preview", sessionId, invite }, signal);
        signal.throwIfAborted();
        const view = data.preview;
        if (
          !object(view) ||
          typeof view.nickname !== "string" ||
          typeof view.roomId !== "string" ||
          typeof view.expiresAt !== "number" ||
          (view.mode !== undefined && !isGameMode(view.mode))
        )
          throw new Error();
        update({
          preview: {
            roomId: view.roomId,
            nickname: view.nickname,
            expiresAt: view.expiresAt,
            mode: view.mode ?? "deathmatch",
          },
        });
        return;
      }
      const data = existing ?? (await loadRoom());
      checkingSeat = false;
      signal.throwIfAborted();
      if (data.room === null) {
        // 未着席でも過去の結果は30分間返る。照合中に届いた新しい招待を消さない。
        if (type === "refresh" && pendingInvite) return;
        if (type === "refresh" && data.finished != null) {
          if (
            !object(data.finished) ||
            (data.finished.seat !== "A" && data.finished.seat !== "B") ||
            (room && data.finished.seat !== room.seat) ||
            (data.finished.roomId !== undefined &&
              (!isRoomId(data.finished.roomId) ||
                (room && data.finished.roomId !== room.roomId))) ||
            !isMatchResult(data.finished.result)
          )
            throw new Error();
          if (
            state.finished?.status === "pending" &&
            (state.finished.seat !== data.finished.seat ||
              !sameMatchResult(state.finished.result, data.finished.result))
          )
            throw new Error();
          reset({
            finished: {
              seat: data.finished.seat,
              result: data.finished.result,
              status: "recorded",
              settlement:
                state.finished?.status === "pending" ? state.finished.settlement : undefined,
            },
            error: "",
          });
          const previous = data.finished.roomId ?? room?.roomId;
          if (isRoomId(previous)) offerRematch(previous);
          return;
        }
        if (type === "refresh" && object(data.rematch) && !data.invalid) {
          const previous = data.rematch.roomId;
          if (!isRoomId(previous) || (room && (previous !== room.roomId || data.released !== true)))
            throw new Error();
          const initial = readOffer(data, previous);
          if (!initial.mode) throw new Error();
          reset({ error: "" });
          offerRematch(previous, initial);
          return;
        }
        const ended = type === "refresh" ? invalidEnding(data.invalid) : null;
        if (type === "refresh" && data.invalid != null && !ended) throw new Error();
        if (state.finished?.status === "pending") {
          if (data.released !== true || data.invalid) throw new Error();
          reset({ ended: "結果の閲覧期限が過ぎました。新しい対戦を始められます。", error: "" });
          return;
        }
        reset({
          ended,
          error: type === "leave" || type === "refresh" ? "" : "部屋は終了しました。",
        });
        return;
      }
      const next = roomFrom(data.room);
      if (
        !next ||
        (type === "join" && (next.roomId !== preview?.roomId || next.mode !== preview.mode)) ||
        (type === "create" && next.mode !== (command.mode ?? "deathmatch"))
      )
        throw new Error();
      if (
        state.finished?.status === "pending" &&
        (!room ||
          room.roomId !== next.roomId ||
          room.seat !== next.seat ||
          next.status !== "starting")
      )
        throw new Error();
      if (next.status === "deleted" || next.status === "expired") {
        reset({ error: "部屋は終了しました。" });
        return;
      }
      const sameSeat = room?.roomId === next.roomId && room.seat === next.seat;
      if (sameSeat && state.room && stale(state.room, next)) return;
      const info = data.invitation;
      let invitation: Invitation | null = null;
      if (next.seat === "A" && next.status === "waiting") {
        const current = sameSeat ? state.invitation : null;
        if (type !== "create" && type !== "refresh") invitation = current;
        else if (object(info) && typeof info.code === "string" && codePattern.test(info.code)) {
          const { code, token } = info;
          if (type === "refresh") invitation = current?.code === code ? current : { code };
          else if (typeof token === "string" && tokenPattern.test(token))
            invitation = { code, token };
        }
      }
      const nickname = next.names[next.seat];
      if (nickname === null || !state.session) throw new Error();
      const member = { ...state.session, nickname };
      if (
        !sameSeat ||
        channel.state.connection === "disposed" ||
        channel.state.connection === "held" ||
        state.finished?.status === "pending"
      )
        reset({
          session: member,
          room: next,
          invitation,
          finished: sameSeat ? state.finished : null,
        });
      else update({ session: member, room: next, invitation });
      if (startupAttempt !== undefined) {
        // 自動再照会では、別タブで進んだ世代を無条件に引き継がない。
        connect(previousGeneration(next) ?? (retried || firstOnly ? 0 : null));
      } else if (type === "create" || type === "join" || type === "refresh") connect(null);
    } catch (cause) {
      if (signal.aborted) return;
      let status = cause instanceof Response ? cause.status : 0;
      if (
        checkingSeat &&
        startupAttempt !== undefined &&
        startupAttempt < 2 &&
        (cause instanceof TypeError || status >= 500)
      ) {
        startupRetry = setTimeout(
          () => void run({ type: "refresh" }, startupAttempt + 1, firstOnly),
          1000,
        );
        update({ error: "通信に失敗しました。本人確認と席の状況を再照会しています。" });
        return;
      }
      if (type === "rename" && (status === 409 || status === 0 || status >= 500)) {
        // 保存後に応答だけ失った場合も、編集開始時の名前に戻したと仮定しない。
        try {
          const current = readSession(await post("/api/session", { type: "resume" }, signal));
          signal.throwIfAborted();
          if (current.sessionId !== session?.sessionId) status = 401;
          else if (
            current.nicknameVersion !== session.nicknameVersion ||
            current.nickname !== session.nickname
          ) {
            update({
              session: current,
              error:
                current.nickname === command.nickname
                  ? ""
                  : "名前が変更されました。現在の名前を確認してください。",
            });
            return;
          }
        } catch (error) {
          if (signal.aborted) return;
          if (error instanceof Response && error.status === 401) status = 401;
        }
      }
      if ((type === "create" || type === "ready") && cause instanceof Response && status === 503) {
        const data: unknown = await cause.json().catch(() => null);
        if (signal.aborted) return;
        if (object(data) && data.error === "capacity") {
          update({
            error:
              type === "create"
                ? "今は部屋の作成を受け付けていません。時間をおいてお試しください。"
                : "今は対戦の開始を受け付けていません。時間をおいてもう一度準備してください。",
          });
          return;
        }
      }
      if (creatingGuest && status === 403) {
        update({ error: "確認できませんでした。もう一度ゲストで始めてください。" });
      } else if (creatingGuest && status === 429) {
        update({ error: "ゲストの作成が続いています。少し待ってからお試しください。" });
      } else if (creatingGuest && status === 503) {
        const data = cause instanceof Response ? await cause.json().catch(() => null) : null;
        if (signal.aborted) return;
        update({
          error:
            object(data) && data.error === "capacity"
              ? "現在、新しいゲストの受付を停止しています。時間をおいてお試しください。"
              : "現在ゲストを作成できません。時間をおいてお試しください。",
        });
      } else if (status === 401) {
        if (!state.session && type === "refresh") return;
        reset({ session: null, error: "セッションが切れました。更新してください。" });
      } else if (status === 409) {
        if (type !== "guest") invite = null;
        update({ preview: null, error: "状態が変わりました。更新して確認してください。" });
      } else if (status === 404) {
        invite = null;
        update({ preview: null, error: "招待が無効か、期限が切れています。" });
      } else if (status === 429) {
        update({ error: "操作が続いています。少し待ってからお試しください。" });
      } else if (status === 400 && (type === "guest" || type === "rename")) {
        update({ error: "ニックネームは1〜12文字で入力してください。" });
      } else update({ error: offline });
    } finally {
      if (!signal.aborted) {
        request = null;
        update({ busy: false });
      }
    }
  }

  async function openStatistics() {
    const sessionId = state.session?.sessionId;
    if (
      disposed ||
      !sessionId ||
      state.busy ||
      state.room ||
      state.preview ||
      state.finished ||
      state.rematch ||
      (state.statistics.status !== "closed" && state.statistics.status !== "error")
    )
      return;
    clearTimeout(startupRetry);
    const controller = new AbortController();
    statisticsRequest = controller;
    const active = () =>
      !disposed &&
      !controller.signal.aborted &&
      statisticsRequest === controller &&
      state.session?.sessionId === sessionId;
    update({ error: "", keySlots: null, statistics: { status: "loading" } });
    try {
      if (!active()) return;
      const data = await post("/api/statistics", { sessionId }, controller.signal, "no-store");
      if (!active()) return;
      if (!isStatistics(data)) throw new Error();
      update({ statistics: { status: "ready", data } });
    } catch (cause) {
      if (!active()) return;
      if (cause instanceof Response && cause.status === 401) {
        reset({ session: null, error: "セッションが切れました。更新してください。" });
      } else {
        update({
          statistics: {
            status: "error",
            message: "戦績を取得できませんでした。再試行してください。",
          },
        });
      }
    } finally {
      if (statisticsRequest === controller) statisticsRequest = null;
    }
  }

  function readInvite() {
    if (!location.hash.startsWith("#invite=")) return null;
    const token = location.hash.slice(8);
    history.replaceState(null, "", location.pathname + location.search);
    return tokenPattern.test(token) ? { token } : null;
  }

  async function openPendingInvite() {
    if (disposed || state.busy || !pendingInvite) return;
    const next = pendingInvite;
    pendingInvite = null;
    if (protectedView()) return;
    invite = next;
    update({ preview: null, keySlots: null });
    if (state.session) await run({ type: "refresh" }, 0, true);
  }

  function onHashChange() {
    const next = readInvite();
    if (!next || protectedView()) return;
    pendingInvite = next;
    if (state.preview) update({ preview: null });
    if (request?.previewing) {
      cancelRequest();
      update({ busy: false });
    }
    void openPendingInvite();
  }

  return {
    async start() {
      if (started || disposed) return;
      started = true;
      window.addEventListener("hashchange", onHashChange);
      invite = readInvite();
      await run({ type: "refresh" }, 0);
    },
    run: (command: ClientCommand, turnstileToken?: string) =>
      run(command, undefined, false, command.type === "guest" ? turnstileToken : undefined),
    openStatistics,
    closeStatistics,
    confirm(input: ConfirmedInput) {
      return state.finished ? false : channel.confirm(input);
    },
    surrender(input: SurrenderInput) {
      return state.finished ? false : channel.surrender(input);
    },
    rematch(choice: RematchChoice) {
      return rematch?.respond(choice);
    },
    dismissResult() {
      if (rematch) return rematch.respond("lobby");
      if (state.finished?.status === "recorded") update({ finished: null });
    },
    dispose() {
      disposed = true;
      if (started) window.removeEventListener("hashchange", onHashChange);
      pendingInvite = null;
      clearTimeout(startupRetry);
      rematch?.dispose();
      cancelRequest();
      cancelStatistics();
      disconnect();
      invite = null;
      usedGuestTokens.clear();
    },
  };
}
