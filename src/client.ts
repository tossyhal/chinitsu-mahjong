import { createBoardChannel, type BoardChannelState } from "./board/channel";
import type { ConfirmedInput, SurrenderInput } from "./board/protocol";
import { createAccountCommands } from "./client-operations";
import {
  apiPath,
  guestBeta,
  invalidEnding,
  isGameMode,
  object,
  post,
  readSession,
  roomFrom,
  stale,
} from "./client-session";
import type { Invitation, LobbyCommand, RoomPreview, RoomView } from "./lobby/protocol";
import { isStatistics, type StatisticsState } from "./lobby/statistics";
import { isMatchResult, sameMatchResult, type FinishedMatch } from "./result/protocol";
import {
  createRematch,
  isRoomId,
  readOffer,
  type RematchView,
  type RematchChoice,
} from "./result/rematch-state";

export { guestBeta } from "./client-session";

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
  let connectionAttempt = 0;
  let acceptedActions = 0;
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

  function beginRequest(type: ClientCommand["type"]) {
    request = { controller: new AbortController(), type };
    const { signal } = request.controller;
    update({ busy: true, error: "" });
    return signal;
  }

  function endRequest(signal: AbortSignal) {
    if (!signal.aborted) {
      request = null;
      update({ busy: false });
    }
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
    connectionAttempt += 1;
    channel.attach(ws, {
      beforeMessage(message, event) {
        if (socket !== ws || !state.room) return false;
        if (message.type === "pending" || message.type === "ended") {
          if (isMatchResult(message.result)) {
            if (
              state.finished?.status === "pending" &&
              !sameMatchResult(state.finished.result, message.result)
            ) {
              update({ error: "対戦結果を確認できません。状況を更新してください。" });
              return false;
            }
            if (message.type === "pending" && request?.type === "requestDeletion") return false;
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
          return false;
        }
        if (message.type !== "lobby" && message.type !== "snapshot") return true;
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
          return false;
        }
        if (message.type === "snapshot") {
          const view = message.snapshot;
          if (!object(view) || !object(view.board) || view.board.seat !== room.seat) {
            event.stopImmediatePropagation();
            return false;
          }
          return true;
        }
        const next = roomFrom(message.room);
        if (
          !next ||
          next.roomId !== room.roomId ||
          next.seat !== room.seat ||
          stale(state.room, next) ||
          state.board.snapshot
        )
          return false;
        if (next.status === "expired" || next.status === "deleted") {
          cancelRequest();
          reset({
            busy: false,
            error:
              next.status === "expired" ? "部屋の期限が切れました。" : "部屋が削除されました。",
          });
          return false;
        }
        if (typeof message.connectionId !== "string" || !message.connectionId) {
          ws.close(4000, "resync");
          return false;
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
        return false;
      },
      afterClose(event) {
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
      },
    });
  }

  const account = createAccountCommands({
    current: () => state,
    closeStatistics,
    begin: beginRequest,
    end: endRequest,
    update,
    reset,
    refresh: () => run({ type: "refresh" }),
  });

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
    const refreshOrigin =
      type === "refresh" && startupAttempt === undefined && room
        ? {
            socket,
            channel,
            attempt: connectionAttempt,
            acceptedActions,
            hasUnresolvedAction: channel.hasUnresolvedAction,
            settledSnapshots: channel.settledSnapshots,
            board: state.board,
          }
        : null;
    if (rematch) {
      if (type === "refresh") await rematch.respond("status");
      return;
    }
    if (type === "requestDeletion" || type === "deleteAccount") return account.deleteAccount(type);
    if (state.finished?.status === "pending" && type !== "refresh") return;
    if (type === "closePasskeys") {
      update({ keySlots: null, error: "" });
      return;
    }
    if (type === "listPasskeys" || type === "addPasskey" || type === "removePasskey")
      return account.manageKeys(command);
    if (state.keySlots) update({ keySlots: null });
    if (type === "registerPasskey" || type === "loginPasskey") return account.authenticate(type);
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
    const signal = beginRequest(type);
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
      const original = refreshOrigin?.board;
      const current = state.board;
      const resync =
        sameSeat &&
        refreshOrigin &&
        refreshOrigin.socket === socket &&
        refreshOrigin.channel === channel &&
        refreshOrigin.attempt === connectionAttempt &&
        refreshOrigin.acceptedActions === acceptedActions &&
        original &&
        original.generation === current.generation &&
        refreshOrigin.settledSnapshots === channel.settledSnapshots &&
        (refreshOrigin.hasUnresolvedAction
          ? channel.hasUnresolvedAction ||
            current.connection === "held" ||
            current.connection === "rejected"
          : (original.connection === current.connection &&
              (!refreshOrigin.socket ||
                original.connection === "connecting" ||
                (original.recoverable && current.recoverable) ||
                (original.connection === "connected" &&
                  !original.snapshot &&
                  !current.snapshot &&
                  next.status === "starting"))) ||
            ((original.connection === "held" || original.connection === "rejected") &&
              (current.connection === "held" || current.connection === "rejected")));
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
      const inviteStartup = firstOnly || invite !== null || pendingInvite !== null;
      const nickname = next.names[next.seat];
      if (nickname === null || !state.session) throw new Error();
      const member = { ...state.session, nickname };
      const restartFinished = state.finished?.status === "pending";
      if (!sameSeat || channel.state.connection === "disposed" || restartFinished)
        reset({
          session: member,
          room: next,
          invitation,
          finished: sameSeat ? state.finished : null,
        });
      else {
        if (resync) {
          clearTimeout(retry);
          const previous = socket;
          socket = null;
          connectionId = null;
          generation = null;
          channel.resync();
          previous?.close();
        }
        update({ session: member, room: next, invitation });
      }
      if (startupAttempt !== undefined) {
        // 自動再照会では、別タブで進んだ世代を無条件に引き継がない。
        connect(previousGeneration(next) ?? (retried || inviteStartup ? 0 : null));
      } else if (
        type === "create" ||
        type === "join" ||
        (type === "refresh" && (!sameSeat || resync || restartFinished))
      )
        connect(null);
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
      endRequest(signal);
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
      await run({ type: "refresh" }, 0, invite !== null);
    },
    run: (command: ClientCommand, turnstileToken?: string) =>
      run(command, undefined, false, command.type === "guest" ? turnstileToken : undefined),
    openStatistics,
    closeStatistics,
    confirm(input: ConfirmedInput) {
      const accepted = !state.finished && channel.confirm(input);
      if (accepted) acceptedActions += 1;
      return accepted;
    },
    surrender(input: SurrenderInput) {
      const accepted =
        !state.finished &&
        !(request?.type === "refresh" && state.board.recoverable) &&
        channel.surrender(input);
      if (accepted) acceptedActions += 1;
      return accepted;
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
