import { DurableObject } from "cloudflare:workers";
import wasm from "../../engine-wasm/target/wasm32-unknown-unknown/release/chinitsu_engine_wasm.wasm";
import { createRoundEngine } from "../../engine-wasm/src/bridge.ts";
import { confirmSeat, currentSeat, releaseSeat, type Reservation } from "../accounts/seats.ts";
import type { RecoveryReservation } from "../accounts/recovery.ts";
import { releaseInvalid } from "../accounts/invalid.ts";
import { finishMatch } from "../accounts/finished.ts";
import { createClock, type Seat } from "./deadlines.ts";
import { createHandFlow, unpresented, type EndResult, type Hand } from "./hand.ts";
import { createHandStorage } from "./hand-storage.ts";
import { createLobby, lobbyView, stepLobby, type Lobby } from "./lobby.ts";
import { chooseRandom } from "./random.ts";
import { acceptsMessage, endedSocket, isCurrent, type Attachment } from "./transport.ts";

const engine = createRoundEngine(wasm);
const seats = ["A", "B"] as const;
type Room = { lobby: Lobby; generations: Record<Seat, number> };
type Notice = { type: "pending" | "ended"; result: EndResult };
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

export class GameTable extends DurableObject<{ DB: D1Database }> {
  private store = createHandStorage(this.ctx.storage, Date.now, async () => (hand) => {
    this.publish(hand);
  });
  private flow = createHandFlow(engine, this.store, Date.now);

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
      if (result.kind === "invalid") this.publish(hand, notice);
      // 戦績の反映を確認できない間は次戦を許可せず、同じ対戦・予約で再照合する。
      const now = Date.now();
      const retryAt = now + Math.min(3_600_000, Math.max(20_000, now - result.at));
      const alarm = await this.ctx.storage.getAlarm();
      if (alarm === null || alarm > retryAt) await this.ctx.storage.setAlarm(retryAt);
      if (source === "recovery") throw Error("Result recovery incomplete");
      if (result.kind !== "invalid") {
        notice.type = "pending";
        this.publish(hand, notice);
      }
      return notice;
    }
    this.publish(hand, notice);
    await this.ctx.storage.deleteAlarm();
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

  private async expire(room: Room, at: number) {
    const step = stepLobby(room.lobby, at, { type: "expire" });
    if (step.kind === "expired") {
      room.lobby = step.lobby;
      await this.saveRoom(room);
    }
    if (room.lobby.status !== "expired" && room.lobby.status !== "deleted") return false;
    this.publish(null);
    await this.clearSeats(room.lobby);
    for (const ws of this.ctx.getWebSockets()) ws.close(1000, "closed");
    return true;
  }

  private async start(room: Room, at: number) {
    if (this.store.load()) return;
    const clock = createClock(crypto.randomUUID(), room.generations);
    for (const seat of seats) {
      const online = this.ctx
        .getWebSockets(seat)
        .some(
          (ws) =>
            ws.readyState === WebSocket.OPEN &&
            isCurrent(attachment(ws), room.lobby.members[seat], room.generations[seat], at),
        );
      if (!online) clock.connections[seat].disconnectedAt = at;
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

  private async recover({ playerId, roomId, reservationId }: RecoveryReservation, at: number) {
    // 巡回から卓への到着までに、退室や別卓への再着席が先行し得る。
    const seat = await currentSeat(this.env.DB, playerId);
    if (seat?.reservationId !== reservationId || seat.roomId !== roomId) return;
    const room = this.room();
    if (!room) {
      if (seat.confirmed || this.store.load()) throw Error("Missing saved room");
      if (at >= seat.expiresAt) await releaseSeat(this.env.DB, seat);
      return;
    }
    const { lobby } = room;
    if (lobby.roomId !== roomId) throw Error("Unexpected room");
    const member = lobby.members[seat.seat];
    const matches = member?.reservationId === reservationId && member.playerId === playerId;
    if (await this.expire(room, at)) {
      if (!matches) await releaseSeat(this.env.DB, seat);
      return;
    }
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
    const hand = this.store.load();
    if (!hand) {
      await this.start(room, at);
      return;
    }
    if (hand.clock.result) {
      await this.finish(hand, "recovery");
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
    if (room && (await this.expire(room, at))) {
      await releaseSeat(this.env.DB, seat);
      return Response.json(null);
    }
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
    if (room.lobby.status === "starting") await this.start(room, at);
    else if (type !== "refresh" || !seat.confirmed) this.publish(null);
    return Response.json(lobbyView(room.lobby, playerId, reservationId));
  }

  private async openSocket(access: Access, at: number) {
    const room = this.room();
    if (!room || (await this.expire(room, at))) return blocked();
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
      const result = await this.flow.presence(hand, at, { seat, generation: current }, "reconnect");
      notice = await this.finish(hand);
      if (notice?.type === "ended") return endedSocket(notice.result);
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
        if (request.headers.get("Upgrade") === "websocket")
          return await this.openSocket(JSON.parse(request.headers.get("X-Table-Access")!), at);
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
        const room = this.room();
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
      const hand = this.store.load();
      if (!hand) return;
      if (hand.clock.result) return;
      await this.flow.presence(hand, at, attachment(ws), "disconnect");
      await this.finish(hand);
    });
  }
  webSocketError(ws: WebSocket) {
    return this.webSocketClose(ws);
  }

  alarm() {
    const at = Date.now();
    return this.ctx.blockConcurrencyWhile(async () => {
      const room = this.room();
      if (!room || (await this.expire(room, at))) return;
      if (room.lobby.status === "waiting") {
        await this.ctx.storage.setAlarm(room.lobby.expiresAt);
        return;
      }
      const hand = this.store.load();
      if (!hand) {
        await this.start(room, at);
        return;
      }
      const result = await this.flow.alarm(hand, at);
      if (result === "ignored" || result === "held") await this.store.resume(this.flow);
      await this.finish(hand);
    });
  }
}
