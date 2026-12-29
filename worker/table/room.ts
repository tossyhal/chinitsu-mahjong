import { DurableObject } from "cloudflare:workers";
import wasm from "../../engine-wasm/target/wasm32-unknown-unknown/release/chinitsu_engine_wasm.wasm";
import { createRoundEngine } from "../../engine-wasm/src/bridge.ts";
import {
  confirmSeat,
  currentSeat,
  releaseSeat,
  roomHasSeats,
  type Reservation,
} from "../accounts/seats.ts";
import { admitStart, reserveNextHand } from "../accounts/admission.ts";
import type { RecoveryReservation } from "../accounts/recovery.ts";
import { rematchPair } from "../accounts/rematch.ts";
import {
  activeSeatSession,
  commitSeatLogin,
  reconcileSeatLogin,
  type SeatLogin,
  type StoredPasskey,
} from "../accounts/passkeys.ts";
import { releaseInvalid } from "../accounts/invalid.ts";
import { issueDeletionChallenge, requestDeletion } from "../accounts/deletion.ts";
import type { Guest } from "../accounts/guests.ts";
import { finishMatch } from "../accounts/finished.ts";
import { createClock, type Seat } from "./deadlines.ts";
import { createHandFlow, unpresented, type EndResult, type Hand } from "./hand.ts";
import { createHandStorage } from "./hand-storage.ts";
import { createLobby, lobbyView, stepLobby, type Lobby } from "./lobby.ts";
import { chooseRandom } from "./random.ts";
import { acceptsMessage, endedSocket, isCurrent, type Attachment } from "./transport.ts";

const engine = createRoundEngine(wasm);
const seats = ["A", "B"] as const;
type Room = { lobby: Lobby; generations: Record<Seat, number>; login?: SeatLogin };
type Notice = { type: "pending" | "ended"; result: EndResult; releaseUnconfirmed?: true };
type VerifiedKey = Omit<StoredPasskey, "publicKey"> & { publicKey: number[] };
export type DeletionCommand = { guest: Guest; seat: Reservation } & (
  | { type: "challenge"; challenge: string }
  | { type: "request"; proof: { key: VerifiedKey; challenge: string; newCounter: number } | null }
);
type WaitingAction = ({ type: "leave" } | { type: "ready" }) & {
  seat: Reservation;
  revision: number;
  connectionId: string;
  sessionId: string;
  sessionGeneration: number;
};
type Command =
  | WaitingAction
  | { type: "create" | "join" | "refresh"; seat: Reservation; nickname: string };

type Access = Omit<Attachment, "generation" | "count" | "windowAt"> & { previous: number | null };

function blocked(status = 409) {
  return new Response(null, { status });
}
function send(ws: WebSocket, message: unknown) {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(message));
  } catch {
    ws.close(1011, "resync");
  }
}
function attachment(ws: WebSocket): Attachment & { lobbyRevision?: number; connectionId?: string } {
  return ws.deserializeAttachment();
}
function replace(ws: WebSocket) {
  send(ws, { type: "replaced" });
  ws.close(4001, "replaced");
}

// 同じWorkerで試遊とβを切り替えても休止側の名前空間を残し、別のD1には接続させない。
export class InactiveTable extends DurableObject {}

export class GameTable extends DurableObject<{ DB: D1Database }> {
  private store = createHandStorage(this.ctx.storage, Date.now, async () => (hand) => {
    this.publish(hand);
  });
  private flow = createHandFlow(engine, this.store, Date.now, (intervalId, at) => {
    // 新規受付用の集計を待って、進行卓の配牌や切断判定を遅らせない。
    this.ctx.waitUntil(
      this.reserveNext(intervalId, at).catch(() => {
        console.warn("Next hand reservation unavailable");
      }),
    );
  });

  private async reserveNext(intervalId: number, at: number) {
    const lobby = this.room()?.lobby;
    if (!lobby?.members.B) throw Error("Missing seats");
    const { A, B } = lobby.members;
    await reserveNextHand(
      this.env.DB,
      lobby.roomId,
      A.reservationId,
      B.reservationId,
      intervalId,
      at,
    );
  }

  private room() {
    return this.ctx.storage.kv.get<Room>("room");
  }

  private publish(hand: Hand | null, notice?: Notice) {
    const room = this.room();
    if (!room) return;
    for (const ws of this.ctx.getWebSockets()) this.update(ws, room, hand, notice);
  }

  private update(ws: WebSocket, room: Room, hand: Hand | null, notice?: Notice) {
    const link = attachment(ws);
    const { seat, generation, playerId, reservationId } = link;
    const current = hand?.clock.connections[seat].generation ?? room.generations[seat];
    if (!isCurrent(link, room.lobby.members[seat], current, Date.now())) return replace(ws);
    if (!hand) {
      const connectionId = link.connectionId ?? crypto.randomUUID();
      ws.serializeAttachment({ ...link, connectionId, lobbyRevision: room.lobby.revision });
      send(ws, {
        type: "lobby",
        generation,
        connectionId,
        room: lobbyView(room.lobby, playerId, reservationId),
      });
      return;
    }
    if (notice) {
      send(ws, notice);
      if (notice.type === "ended") ws.close(1000, "ended");
      return;
    }
    if (unpresented(hand)) {
      send(ws, { type: "held" });
      return;
    }
    send(ws, { type: "snapshot", generation, snapshot: this.flow.view(hand, seat) });
  }

  private async ensureCleanupAlarm(endedAt: number) {
    // D1で最後の席が消えると巡回から外れる。卓の削除が済むまで再試行経路を残す。
    const now = Date.now();
    const retryAt = now + Math.min(3_600_000, Math.max(20_000, now - endedAt));
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > retryAt) await this.ctx.storage.setAlarm(retryAt);
  }

  private async finish(
    before: Hand,
    source: "event" | "recovery" = "event",
  ): Promise<Notice | null> {
    const hand = this.store.load();
    if (!hand) throw Error("Missing hand");
    // 新規受付は prepareOpen で通知済み。同じ受付での最初の申告は本人にだけ返す。
    if (
      !hand.clock.result &&
      hand.handId === before.handId &&
      hand.clock.lastReceiptId === before.clock.lastReceiptId &&
      hand.accepted.length > before.accepted.length
    ) {
      if (hand.kind === "draw_pending") {
        const room = this.room();
        if (room)
          for (const ws of this.ctx.getWebSockets(hand.accepted.at(-1)!.seat))
            this.update(ws, room, hand);
      } else this.publish(hand);
    }
    if (hand.clock.result?.kind === "settled" && !before.clock.result) this.publish(hand);
    if (!hand.clock.result) return null;
    const lobby = this.room()?.lobby;
    if (!lobby?.members.B) throw Error("Missing seats");
    const { A, B } = lobby.members;
    const result = this.flow.outcome(hand);
    const notice: Notice = { type: "ended", result };
    await this.ensureCleanupAlarm(result.at);
    try {
      if (result.kind === "invalid") {
        await releaseInvalid(
          this.env.DB,
          lobby.roomId,
          [A.reservationId, B.reservationId],
          result.at,
          result.reason,
        );
      } else {
        await finishMatch(
          this.env.DB,
          lobby.roomId,
          hand.clock.matchId,
          { A, B },
          result,
          hand.match.mode,
        );
      }
    } catch {
      // 無効は卓で確定済み。席解放後に応答を失うと次の巡回では拾えない。
      if (result.kind === "invalid") {
        notice.releaseUnconfirmed = true;
        this.publish(hand, notice);
      }
      // 戦績の反映を確認できない間は次戦を許可せず、同じ対戦・予約で再照合する。
      if (source === "recovery") throw Error("Result recovery incomplete");
      if (result.kind !== "invalid") {
        notice.type = "pending";
        this.publish(hand, notice);
      }
      return notice;
    }
    this.publish(hand, notice);
    await this.store.deleteTableData();
    return notice;
  }

  private async saveRoom(room: Room) {
    const storage = this.ctx.storage;
    await storage.transaction(async () => {
      storage.kv.put("room", room);
      if (room.lobby.status === "waiting" && (await storage.getAlarm()) === null)
        await storage.setAlarm(room.lobby.expiresAt);
    });
    await storage.sync();
  }

  private async clearSeats(lobby: Lobby) {
    for (const seat of seats) {
      const member = lobby.members[seat];
      if (member)
        await releaseSeat(this.env.DB, {
          roomId: lobby.roomId,
          playerId: member.playerId,
          reservationId: member.reservationId,
          seat,
          expiresAt: lobby.expiresAt,
          mode: lobby.mode ?? "deathmatch",
          confirmed: true,
        });
    }
  }

  private async expire(room: Room, at: number, arriving?: Reservation) {
    const step = stepLobby(room.lobby, at, { type: "expire" });
    if (step.kind === "expired") {
      room.lobby = step.lobby;
      await this.saveRoom(room);
    }
    if (room.lobby.status !== "expired" && room.lobby.status !== "deleted") return false;
    this.publish(null);
    await this.ensureCleanupAlarm(room.lobby.expiresAt);
    await this.clearSeats(room.lobby);
    // 退出を保存した直後に解放が失敗した席は、すでに members にいない。
    if (arriving && room.lobby.members[arriving.seat]?.reservationId !== arriving.reservationId)
      await releaseSeat(this.env.DB, arriving);
    for (const ws of this.ctx.getWebSockets()) ws.close(1000, "closed");
    if (!(await roomHasSeats(this.env.DB, room.lobby.roomId))) await this.store.deleteTableData();
    return true;
  }

  private online(room: Room, seat: Seat, generation: number, at: number) {
    return this.ctx
      .getWebSockets(seat)
      .some(
        (ws) =>
          ws.readyState === WebSocket.OPEN &&
          isCurrent(attachment(ws), room.lobby.members[seat], generation, at),
      );
  }

  // 復帰の保存後、WebSocket の受け入れ前に停止すると、新世代の切断通知は届かない。
  private async reconcileSockets(hand: Hand, at: number, closing?: Attachment) {
    for (const seat of seats) {
      if (hand.clock.result) break;
      const { generation, disconnectedAt } = hand.clock.connections[seat];
      const sockets = this.ctx.getWebSockets(seat);
      if (disconnectedAt !== null) {
        const stale = sockets.filter((ws) => attachment(ws)?.generation !== generation);
        if (stale.length) {
          await this.ctx.storage.sync();
          for (const ws of stale) replace(ws);
        }
        continue;
      }
      if (closing?.seat === seat) {
        await this.flow.presence(hand, at, closing, "disconnect");
      } else {
        if (sockets.some((ws) => attachment(ws)?.generation === generation)) continue;
        // 同期応答を失った場合、読み戻した世代だけを根拠に旧接続を失効させない。
        await this.ctx.storage.sync();
        await this.flow.presence(hand, at, { seat, generation }, "missingSocket");
        for (const ws of sockets) replace(ws);
      }
      hand = this.store.load()!;
    }
    return hand;
  }

  private async start(room: Room) {
    if (this.store.load()) return;
    // 卓の復元・保存に要した時間を開始後の双方不在に含めない。
    const at = Date.now();
    const clock = createClock(crypto.randomUUID(), room.generations);
    for (const seat of seats) {
      if (!this.online(room, seat, room.generations[seat], at))
        clock.connections[seat].disconnectedAt = at;
    }
    await this.flow.start(clock, {
      dealer: chooseRandom(seats),
      mode: room.lobby.mode ?? "deathmatch",
      handId: crypto.randomUUID(),
      points: [100000, 100000],
      honba: 0,
      deposits: 0,
    });
  }

  // 再戦は卓への初回到着より先にD1で両席と開始枠が確定する。待機室や再計上を経由しない。
  private async restoreRematch(seat: RecoveryReservation): Promise<Room | undefined> {
    if (this.store.load()) throw Error("Missing saved room");
    const pair = await rematchPair(this.env.DB, seat);
    if (!pair) return;
    const room: Room = {
      lobby: {
        ...pair,
        roomId: seat.roomId,
        status: "starting",
        expiresAt: 0,
        revision: 0,
        ready: { A: true, B: true },
      },
      generations: { A: 0, B: 0 },
    };
    await this.saveRoom(room);
    return room;
  }

  private async recover({ playerId, roomId, reservationId }: RecoveryReservation, at: number) {
    // 巡回から卓への到着までに、退室や別卓への再着席が先行し得る。
    const seat = await currentSeat(this.env.DB, playerId);
    if (seat?.reservationId !== reservationId || seat.roomId !== roomId) return;
    const room = this.room() ?? (seat.confirmed ? await this.restoreRematch(seat) : undefined);
    if (!room) {
      if (seat.confirmed || this.store.load()) throw Error("Missing saved room");
      if (at >= seat.expiresAt) await releaseSeat(this.env.DB, seat);
      return;
    }
    const { lobby } = room;
    if (lobby.roomId !== roomId) throw Error("Unexpected room");
    const member = lobby.members[seat.seat];
    const matches = member?.reservationId === reservationId && member.playerId === playerId;
    if (await this.expire(room, at, seat)) return;
    if (!matches) {
      if (lobby.status !== "waiting") throw Error("Unexpected active seat");
      if (seat.confirmed || at >= seat.expiresAt) await releaseSeat(this.env.DB, seat);
    } else if (!seat.confirmed && !(await confirmSeat(this.env.DB, seat))) return;
    if (lobby.status === "waiting") {
      // D1の応答が失われた場合、入退室を保存しても相手への通知に届かない。
      for (const ws of this.ctx.getWebSockets()) {
        if (attachment(ws).lobbyRevision !== lobby.revision) this.update(ws, room, null);
      }
      return;
    }
    const saved = this.store.load();
    if (!saved) {
      await this.start(room);
      return;
    }
    const hand = await this.reconcileSockets(saved, at);
    if (hand.clock.result) {
      await this.finish(saved, "recovery");
      return;
    }
    if (unpresented(hand) || (await this.ctx.storage.getAlarm()) === null) {
      const status = await this.store.resume(this.flow, at);
      if (status === "ended") await this.finish(hand, "recovery");
    }
  }

  private canAct(room: Room, action: WaitingAction, at: number) {
    const { seat, playerId, reservationId } = action.seat;
    // HTTPだけでは同じCookieを共有する新旧タブを区別できない。
    return this.ctx.getWebSockets(seat).some((ws) => {
      const link = attachment(ws);
      return (
        ws.readyState === WebSocket.OPEN &&
        link.connectionId !== undefined &&
        link.connectionId === action.connectionId &&
        link.sessionId === action.sessionId &&
        link.sessionGeneration === action.sessionGeneration &&
        link.playerId === playerId &&
        link.reservationId === reservationId &&
        isCurrent(link, room.lobby.members[seat], room.generations[seat], at)
      );
    });
  }

  private async lobby(command: Command, at: number) {
    const { seat, type } = command;
    const { playerId, reservationId, roomId } = seat;
    let room = this.room();
    if (!room && type === "refresh" && seat.confirmed) room = await this.restoreRematch(seat);
    if (room && (await this.expire(room, at, seat))) return Response.json(null);
    if (type === "ready" || type === "leave") {
      if (
        !seat.confirmed ||
        !room ||
        room.lobby.status !== "waiting" ||
        !this.canAct(room, command, at)
      )
        return blocked();
    } else if (!room || !seat.confirmed) {
      const member = { playerId, reservationId, nickname: command.nickname };
      // D1の予約から卓への到着までに、退室と新しい予約が先行していないか照合する。
      const active = await currentSeat(this.env.DB, playerId);
      if (active?.reservationId !== reservationId) return blocked();
      if (!room && seat.seat === "A" && !active.confirmed && seat.expiresAt > at) {
        const lobby = createLobby(roomId, member, at, seat.mode);
        lobby.expiresAt = seat.expiresAt;
        room = { lobby, generations: { A: 0, B: 0 } };
        await this.saveRoom(room);
      } else if (room && seat.seat === "B" && !active.confirmed) {
        const step = stepLobby(room.lobby, at, { type: "join", member });
        if (step.kind === "accepted") {
          room.lobby = step.lobby;
          await this.saveRoom(room);
        }
      }
    }
    if (!room || !lobbyView(room.lobby, playerId, reservationId)) {
      if (!room && seat.confirmed) return blocked(503);
      await releaseSeat(this.env.DB, seat);
      return type === "refresh" ? Response.json(null) : blocked();
    }
    if (!seat.confirmed && !(await confirmSeat(this.env.DB, seat))) return blocked();
    if (type === "ready" || type === "leave") {
      const step = stepLobby(room.lobby, at, {
        type,
        playerId,
        reservationId,
        revision: command.revision,
      });
      if (step.kind === "rejected") return blocked();
      // starting を保存した後の復旧は新規受付ではない。枠は両席の準備が揃った時だけ確保する。
      if (step.kind === "starting") {
        const { A, B } = step.lobby.members;
        if (!B) return blocked();
        if (!(await admitStart(this.env.DB, roomId, A.reservationId, B.reservationId, at)))
          return new Response(null, { status: 503, headers: { "X-Chinitsu-Admission": "closed" } });
      }
      room.lobby = step.lobby;
      if (step.kind !== "ignored") await this.saveRoom(room);
      if (type === "leave") {
        if (step.kind === "deleted") await this.expire(room, at);
        else {
          await releaseSeat(this.env.DB, seat);
          this.publish(null);
        }
        return Response.json(null);
      }
    }
    if (room.lobby.status === "starting") await this.start(room);
    else if (type !== "refresh" || !seat.confirmed) this.publish(null);
    return Response.json(lobbyView(room.lobby, playerId, reservationId));
  }

  private async deletion(command: DeletionCommand) {
    const { guest, seat } = command;
    const room = this.room();
    const member = room?.lobby.members[seat.seat];
    const result = this.store.load()?.clock.result;
    if (
      !room ||
      room.lobby.roomId !== seat.roomId ||
      !result ||
      result.kind === "invalid" ||
      member?.playerId !== guest.playerId ||
      member.reservationId !== seat.reservationId ||
      (member.sessionGeneration !== undefined && member.sessionGeneration !== guest.generation)
    )
      return blocked();
    // 保存応答を失った直後に、未同期の終了状態だけで退会を受け付けない。
    await this.ctx.storage.sync();
    const db = this.env.DB;
    if (command.type === "challenge") {
      const issued = await issueDeletionChallenge(
        db,
        guest,
        command.challenge,
        Date.now(),
        seat.reservationId,
      );
      return issued ? new Response(null, { status: 204 }) : blocked(429);
    }
    const proof = command.proof;
    const verified = proof && {
      ...proof,
      key: { ...proof.key, publicKey: new Uint8Array(proof.key.publicKey) },
    };
    // 受付後にD1の応答だけを失った場合も、失効した席に終了通知を送らない。
    let revoke = true;
    try {
      revoke = await requestDeletion(db, guest, verified, seat.reservationId, Date.now());
      return revoke ? new Response(null, { status: 204 }) : blocked();
    } finally {
      if (revoke) for (const ws of this.ctx.getWebSockets(seat.seat)) replace(ws);
    }
  }

  private async login(login: SeatLogin, at: number) {
    const room = this.room() ?? (await this.restoreRematch(login));
    if (!room || room.lobby.roomId !== login.roomId || (await this.expire(room, at)))
      return blocked();
    const member = room.lobby.members[login.seat];
    if (
      member?.playerId !== login.playerId ||
      member.reservationId !== login.reservationId ||
      (member.sessionGeneration !== undefined && member.sessionGeneration !== login.generation)
    )
      return blocked();
    let hand = this.store.load();
    if (!hand && room.lobby.status === "starting") {
      await this.start(room);
      hand = this.store.load();
    }
    if (hand?.clock.result) {
      // 認証の準備から卓への到着までに戦績反映と席解放が完了している場合がある。
      const seat = await currentSeat(this.env.DB, login.playerId);
      if (seat?.reservationId !== login.reservationId) return blocked();
    } else if (hand) {
      if (unpresented(hand)) return blocked(503);
      const checked = await this.reconcileSockets(hand, at);
      const step = await this.flow.alarm(checked, at);
      if ((checked.clock.result || step !== "ignored") && (await this.finish(hand)))
        return blocked();
    }
    // D1の応答消失・卓の再起動をまたいで、交代の成否が判明するまで両端末を保留する。
    room.login = login;
    await this.saveRoom(room);
    let committed = false;
    let interrupted = false;
    try {
      committed = !!(await commitSeatLogin(this.env.DB, login, Date.now()));
    } catch {
      interrupted = true;
    }
    if (!committed) committed = (await reconcileSeatLogin(this.env.DB, login)) === "committed";
    await this.completeLogin(room, login, committed, interrupted ? Date.now() : at, interrupted);
    return committed ? new Response(null, { status: 204 }) : blocked(interrupted ? 503 : 409);
  }

  private async completeLogin(
    room: Room,
    login: SeatLogin,
    committed: boolean,
    at: number,
    recovering: boolean,
  ) {
    const member = room.lobby.members[login.seat];
    if (member?.reservationId !== login.reservationId || member.playerId !== login.playerId)
      throw Error("Seat changed during login");
    if (committed) member.sessionGeneration = login.generation + 1;
    const hand = this.store.load();
    const interrupted = recovering && hand && (await this.flow.resolveLoginHold(hand, at));
    if (hand && !hand.clock.result && !interrupted) {
      // ログインはまだ接続ではない。切断済みなら元の時刻を維持し、復帰は新WSで判定する。
      for (const seat of seats) {
        const current = hand.clock.connections[seat];
        if (current.disconnectedAt !== null) continue;
        const revoked = committed && seat === login.seat;
        if (!revoked && (!recovering || this.online(room, seat, current.generation, at))) continue;
        await this.flow.presence(
          this.store.load()!,
          at,
          { seat, generation: current.generation },
          "disconnect",
        );
      }
    }
    delete room.login;
    await this.saveRoom(room);
    if (committed) for (const ws of this.ctx.getWebSockets(login.seat)) replace(ws);
    if (interrupted) await this.finish(hand);
    else if (recovering && hand && !hand.clock.result) this.publish(this.store.load());
  }

  private async reconcileLogin(at: number) {
    const room = this.room();
    if (room?.login) {
      const result = await reconcileSeatLogin(this.env.DB, room.login);
      await this.completeLogin(room, room.login, result === "committed", at, true);
      return this.room();
    }
    return room;
  }

  private async openSocket(access: Access, at: number) {
    const room = this.room();
    if (!room || (await this.expire(room, at))) return blocked();
    // Gatewayの認証後、卓の受付までに別のログインが先行し得る。
    if (!(await activeSeatSession(this.env.DB, access, at))) return blocked(403);
    const { seat, previous, ...identity } = access;
    const hand = this.store.load();
    const current = hand?.clock.connections[seat].generation ?? room.generations[seat];
    if (
      !isCurrent(
        { ...identity, seat, generation: current, windowAt: at, count: 0 },
        room.lobby.members[seat],
        current,
        at,
      )
    )
      return blocked(403);
    const [client, ws] = Object.values(new WebSocketPair());
    const response = new Response(null, {
      status: 101,
      webSocket: client,
      headers: { "Sec-WebSocket-Protocol": "chinitsu-v1" },
    });
    if (previous !== null && previous !== current) {
      ws.accept();
      replace(ws);
      return response;
    }
    const link: Attachment = { ...identity, seat, generation: current + 1, windowAt: at, count: 0 };
    let notice: Notice | null = null;
    if (hand) {
      const checked = await this.reconcileSockets(hand, at);
      const result = await this.flow.presence(
        checked,
        at,
        { seat, generation: current },
        "reconnect",
      );
      notice = await this.finish(hand);
      if (notice?.type === "ended") return endedSocket(notice.result, notice.releaseUnconfirmed);
      if (notice?.type === "pending") {
        // 終了済みの卓では通知だけを待つ。操作世代を進めない。
        link.generation = this.store.load()!.clock.connections[seat].generation;
      } else if (result !== "accepted") return blocked(503);
    } else {
      room.generations[seat] = link.generation;
      await this.saveRoom(room);
    }
    for (const other of this.ctx.getWebSockets(seat)) replace(other);
    this.ctx.acceptWebSocket(ws, [seat]);
    ws.serializeAttachment(link);
    this.update(ws, room, this.store.load(), notice ?? undefined);
    return response;
  }

  fetch(request: Request) {
    const at = Date.now();
    return this.ctx.blockConcurrencyWhile(async () => {
      try {
        await this.reconcileLogin(at);
        if (new URL(request.url).pathname === "/deletion")
          return await this.deletion(await request.json<DeletionCommand>());
        if (new URL(request.url).pathname === "/login")
          return await this.login(await request.json<SeatLogin>(), at);
        if (request.headers.get("Upgrade") === "websocket") {
          try {
            return await this.openSocket(JSON.parse(request.headers.get("X-Table-Access")!), at);
          } catch {
            const saved = this.store.load();
            if (saved && !saved.clock.result) {
              const hand = await this.reconcileSockets(saved, Date.now());
              if (hand.clock.result) await this.finish(saved);
            }
            return blocked(503);
          }
        }
        if (new URL(request.url).pathname === "/recover") {
          await this.recover(await request.json<RecoveryReservation>(), at);
          return new Response(null, { status: 204 });
        }
        return await this.lobby(await request.json<Command>(), at);
      } catch {
        return blocked(503);
      }
    });
  }

  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    const at = Date.now();
    return this.ctx.blockConcurrencyWhile(async () => {
      try {
        const link = attachment(ws);
        if (!acceptsMessage(link, data, at) || typeof data !== "string") {
          ws.close(1008, "limit");
          return;
        }
        ws.serializeAttachment(link);
        // 権限照合前の入力は未処理と断定できる。保存の成否が不明な held と区別する。
        let room;
        try {
          room = await this.reconcileLogin(at);
        } catch {
          send(ws, { type: "rejected" });
          return;
        }
        const hand = this.store.load();
        if (!room || !hand) {
          send(ws, { type: "rejected" });
          return;
        }
        if (
          !isCurrent(
            link,
            room.lobby.members[link.seat],
            hand.clock.connections[link.seat].generation,
            at,
          )
        )
          return replace(ws);
        if (hand.clock.result) return;
        let input: unknown;
        try {
          input = JSON.parse(data);
        } catch {
          input = null;
        }
        const result = await this.flow.receive(hand, at, link, input);
        if (result === "held") {
          send(ws, { type: "held" });
          return;
        }
        if (result === "rejected" || result === "duplicate") {
          if (result === "rejected") send(ws, { type: "rejected" });
          this.update(ws, room, hand);
          return;
        }
        await this.finish(hand);
      } catch {
        send(ws, { type: "held" });
      }
    });
  }

  webSocketClose(ws: WebSocket) {
    const at = Date.now();
    return this.ctx.blockConcurrencyWhile(async () => {
      const room = await this.reconcileLogin(at);
      const hand = this.store.load();
      if (!hand || hand.clock.result || !room) return;
      const link = attachment(ws);
      const member = room.lobby.members[link.seat];
      if (
        hand.clock.connections[link.seat].generation !== link.generation ||
        (member?.sessionGeneration !== undefined &&
          member.sessionGeneration !== link.sessionGeneration)
      )
        return;
      await this.reconcileSockets(hand, at, link);
      await this.finish(hand);
    });
  }
  webSocketError(ws: WebSocket) {
    return this.webSocketClose(ws);
  }

  alarm() {
    const at = Date.now();
    return this.ctx.blockConcurrencyWhile(async () => {
      const room = await this.reconcileLogin(at);
      if (!room || (await this.expire(room, at))) return;
      if (room.lobby.status === "waiting") {
        await this.ctx.storage.setAlarm(room.lobby.expiresAt);
        return;
      }
      const saved = this.store.load();
      if (!saved) {
        await this.start(room);
        return;
      }
      const hand = await this.reconcileSockets(saved, at);
      const result = await this.flow.alarm(hand, at);
      if (result === "ignored" || result === "held") await this.store.resume(this.flow);
      await this.finish(saved);
    });
  }
}
