import { admit, isRoomCapacityError } from "./accounts/admission.ts";
import { authenticateGuest, type Guest } from "./accounts/guests.ts";
import {
  createRoom,
  currentHostCode,
  currentSeat,
  previewRoom,
  reserveSeat,
  type Invite,
  type Reservation,
} from "./accounts/seats.ts";
import { command, reply, sameOrigin, type TableContext } from "./gateway.ts";
import { invalidNotice } from "./accounts/invalid.ts";
import { finishedNotice } from "./accounts/finished.ts";
import { rematchState, respondToRematch } from "./accounts/rematch.ts";
import type { LobbyView } from "./table/lobby.ts";
import { admissionClosed, admissionHeader, lobbyRequest, socketRequest } from "./table/ingress.ts";
import { endedSocket, socketIntent } from "./table/transport.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function inviteOf(value: unknown): Invite | null {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 1) return null;
  if ("code" in value && typeof value.code === "string" && /^\d{6}$/.test(value.code))
    return { code: value.code };
  if ("token" in value && typeof value.token === "string" && /^[0-9a-f]{64}$/.test(value.token))
    return { token: value.token };
  return null;
}

type RoomInput =
  | { type: "create"; sessionId: string; mode?: unknown }
  | { type: "refresh"; sessionId: string; roomId?: string }
  | { type: "preview"; sessionId: string; invite: unknown }
  | { type: "join"; sessionId: string; roomId: string; invite: unknown }
  | {
      type: "leave" | "ready";
      sessionId: string;
      roomId: string;
      revision: number;
      connectionId: string;
    }
  | { type: "rematch"; sessionId: string; roomId: string; choice: "accept" | "decline" | "status" };

function isRoomInput(input: Record<string, unknown>, invite: Invite | null): input is RoomInput {
  const { type, sessionId, roomId, revision, connectionId, choice } = input;
  const size = Object.keys(input).length;
  return (
    typeof sessionId === "string" &&
    ((type === "create" && (size === 2 || (size === 3 && "mode" in input))) ||
      (type === "rematch" &&
        size === 4 &&
        typeof roomId === "string" &&
        uuid.test(roomId) &&
        (choice === "accept" || choice === "decline" || choice === "status")) ||
      (type === "refresh" && size === 2) ||
      (type === "refresh" && typeof roomId === "string" && size === 3) ||
      (type === "preview" && !!invite && size === 3) ||
      (type === "join" && !!invite && typeof roomId === "string" && size === 4) ||
      ((type === "leave" || type === "ready") &&
        typeof roomId === "string" &&
        Number.isSafeInteger(revision) &&
        typeof connectionId === "string" &&
        uuid.test(connectionId) &&
        size === 5))
  );
}

async function releasedRoom(db: D1Database, guest: Guest, target: string | null) {
  const now = Date.now();
  const finished = await finishedNotice(db, guest.playerId, target, now);
  const invalid = finished ? null : await invalidNotice(db, guest.playerId, target, now);
  const result = {
    room: null,
    finished,
    invalid: invalid ?? undefined,
    released: target === null ? undefined : true,
  };
  if (finished || invalid) return reply(200, result);
  // 反映が30分以上遅れると、結果の閲覧期限を過ぎてから再戦の受付が始まる。
  const rematch = await rematchState(db, guest, target);
  if (!rematch) return reply(401);
  if (rematch.status === "started") return reply(409);
  return reply(
    200,
    "expiresAt" in rematch ? { ...result, rematch, serverNow: Date.now() } : result,
  );
}

export async function roomCommand(
  request: Request,
  db: D1Database,
  ctx: TableContext,
  recoveryOnly?: Response,
) {
  const input = await command(request);
  const receivedAt = Date.now();
  if (input instanceof Response) return input;
  if (recoveryOnly && input.type !== "refresh") return recoveryOnly;
  const invite = inviteOf(input.invite);
  if (!isRoomInput(input, invite)) return reply(400);
  const { type, sessionId } = input;
  const roomId = "roomId" in input ? input.roomId : undefined;
  const isRematch = type === "rematch";
  const guest = await authenticateGuest(db, request.headers.get("Cookie"), Date.now());
  if (!guest || guest.sessionId !== sessionId) return reply(401);
  const { playerId } = guest;
  let nickname = guest.nickname;
  const now = Date.now();
  let seat: Reservation | null;
  let invitation: { code: string; token?: string } | undefined;
  if (type === "rematch") {
    if (input.choice === "accept" && !(await admit(db, playerId, "create", receivedAt)))
      return reply(429);
    const rematch =
      input.choice === "status"
        ? await rematchState(db, guest, input.roomId)
        : await respondToRematch(db, guest, input.roomId, input.choice, receivedAt);
    if (!rematch) return reply(401);
    if (rematch.status !== "started") return reply(200, { rematch, serverNow: Date.now() });
    seat = await currentSeat(db, playerId);
    if (!seat?.confirmed || seat.roomId !== rematch.roomId) return reply(409);
  } else if (type === "create") {
    const mode = input.mode === undefined ? "deathmatch" : input.mode;
    if (mode !== "deathmatch" && mode !== "east" && mode !== "half") return reply(400);
    if (!(await admit(db, playerId, "create", now))) return reply(429);
    try {
      const result = await createRoom(db, guest, now, mode);
      if (!result) return reply(409);
      seat = result.reservation;
      invitation = { code: result.code, token: result.token };
    } catch (error) {
      if (isRoomCapacityError(error)) return reply(503, { error: "capacity" });
      throw error;
    }
  } else if (type === "preview" || type === "join") {
    if (!invite || !(await admit(db, playerId, "invite", now))) return reply(429);
    if (type === "preview") {
      const preview = await previewRoom(db, invite, now);
      return preview ? reply(200, { preview }) : reply(404);
    }
    if (typeof roomId !== "string") return reply(400);
    seat = await reserveSeat(db, guest, roomId, invite, now);
    if (!seat) return reply(409);
  } else {
    seat = await currentSeat(db, playerId);
    if (!seat) {
      if (type !== "refresh") return reply(409);
      return releasedRoom(db, guest, typeof roomId === "string" ? roomId : null);
    }
    if (type !== "refresh" && (seat.roomId !== roomId || !seat.confirmed)) return reply(409);
    if (!seat.confirmed) {
      // 認証と予約の取得の間に、別タブで改名してから着席した可能性がある。
      const current = await authenticateGuest(db, request.headers.get("Cookie"), Date.now());
      if (!current || current.sessionId !== sessionId || current.playerId !== playerId)
        return reply(401);
      nickname = current.nickname;
    }
  }
  const table = ctx.exports.GameTable.getByName(seat.roomId);
  const response = await table.fetch(
    lobbyRequest(
      type === "ready" || type === "leave"
        ? {
            type,
            seat,
            revision: input.revision,
            connectionId: input.connectionId,
            sessionId,
            sessionGeneration: guest.generation,
          }
        : { type: isRematch ? "refresh" : type, seat, nickname },
    ),
  );
  if (
    type === "ready" &&
    response.status === 503 &&
    response.headers.get(admissionHeader) === admissionClosed
  )
    return reply(503, { error: "capacity" });
  if (type === "refresh" && response.status === 409 && !(await currentSeat(db, playerId))) {
    // 席の取得から卓への到着までに終局・清掃や別端末への交代が完了し得る。
    const current = await authenticateGuest(db, request.headers.get("Cookie"), Date.now());
    if (!current || current.sessionId !== sessionId || current.playerId !== playerId)
      return reply(401);
    return releasedRoom(db, current, typeof roomId === "string" ? roomId : seat.roomId);
  }
  if (!response.ok) return reply(response.status);
  const room = await response.json<LobbyView | null>();
  if (isRematch) {
    if (
      room?.roomId !== seat.roomId ||
      room.seat !== seat.seat ||
      room.mode !== seat.mode ||
      room.status !== "starting" ||
      !room.ready.A ||
      !room.ready.B
    )
      return reply(409);
    return reply(200, {
      rematch: { status: "started", roomId: seat.roomId },
      serverNow: Date.now(),
      room: {
        roomId: room.roomId,
        mode: room.mode,
        status: room.status,
        expiresAt: room.expiresAt,
        revision: room.revision,
        seat: room.seat,
        names: { A: room.names.A, B: room.names.B },
        ready: { A: true, B: true },
      },
    });
  }
  if (
    type === "refresh" &&
    seat.seat === "A" &&
    room?.roomId === seat.roomId &&
    room.status === "waiting" &&
    room.seat === "A" &&
    typeof room.names?.A === "string"
  ) {
    // 認証後に別タブで改名・着席が完了し得るため、卓に確定した名前で照合する。
    const code = await currentHostCode(db, { ...guest, nickname: room.names.A }, seat, Date.now());
    if (code !== null) invitation = { code };
  }
  return reply(200, { room, invitation });
}

async function releasedSocket(db: D1Database, playerId: string, roomId: string) {
  const now = Date.now();
  const finished = await finishedNotice(db, playerId, roomId, now);
  const result = finished?.result ?? (await invalidNotice(db, playerId, roomId, now));
  return result ? endedSocket(result) : null;
}

export async function connect(request: Request, db: D1Database, ctx: TableContext) {
  if (!sameOrigin(request)) return reply(403);
  if (
    request.method !== "GET" ||
    new URL(request.url).search ||
    request.headers.get("Upgrade")?.toLowerCase() !== "websocket"
  )
    return reply(400);
  const intent = socketIntent(request.headers.get("Sec-WebSocket-Protocol"));
  if (!intent) return reply(400);
  const guest = await authenticateGuest(db, request.headers.get("Cookie"), Date.now());
  if (!guest || intent.sessionId !== guest.sessionId) return reply(401);
  if (!(await admit(db, guest.playerId, "connect", Date.now()))) return reply(429);
  const seat = await currentSeat(db, guest.playerId);
  if (!seat) return (await releasedSocket(db, guest.playerId, intent.roomId)) ?? reply(403);
  if (!seat.confirmed || seat.roomId !== intent.roomId) return reply(403);
  const access = {
    playerId: guest.playerId,
    sessionId: guest.sessionId,
    sessionGeneration: guest.generation,
    expiresAt: guest.expiresAt,
    seat: seat.seat,
    reservationId: seat.reservationId,
    previous: intent.previous,
  };
  const response = await ctx.exports.GameTable.getByName(seat.roomId).fetch(socketRequest(access));
  if (response.status !== 409 || (await currentSeat(db, guest.playerId))) return response;
  const current = await authenticateGuest(db, request.headers.get("Cookie"), Date.now());
  if (
    !current ||
    current.playerId !== guest.playerId ||
    current.sessionId !== guest.sessionId ||
    current.generation !== guest.generation
  )
    return reply(401);
  return (await releasedSocket(db, current.playerId, seat.roomId)) ?? response;
}
