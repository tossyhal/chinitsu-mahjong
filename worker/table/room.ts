import { DurableObject } from "cloudflare:workers";
import wasm from "../../engine-wasm/target/wasm32-unknown-unknown/release/chinitsu_engine_wasm.wasm";
import { createRoundEngine } from "../../engine-wasm/src/bridge.ts";
import { confirmSeat, currentSeat, releaseSeat, type Reservation } from "../accounts/seats.ts";
import { releaseInvalid } from "../accounts/invalid.ts";
import { createClock, type Seat } from "./deadlines.ts";
import { createHandFlow, type Hand } from "./hand.ts";
import { createHandStorage } from "./hand-storage.ts";
import { createLobby, lobbyView, stepLobby, type Lobby } from "./lobby.ts";
import { chooseRandom } from "./random.ts";
import { acceptsMessage, endedSocket, isCurrent, type Attachment } from "./transport.ts";

const engine = createRoundEngine(wasm);
const seats = ["A", "B"] as const;
type Room = { lobby: Lobby; generations: Record<Seat, number> };
type Command = {
  type: "create" | "join" | "refresh" | "leave" | "ready";
  seat: Reservation;
  nickname: string;
  revision: number;
};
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
function attachment(ws: WebSocket): Attachment {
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

  private publish(hand: Hand | null) {
    const room = this.room();
    if (!room) return;
    for (const ws of this.ctx.getWebSockets()) this.update(ws, room, hand);
  }

  private update(ws: WebSocket, room: Room, hand: Hand | null) {
    const link = attachment(ws);
    const { seat, generation, playerId, reservationId } = link;
    const current = hand?.clock.connections[seat].generation ?? room.generations[seat];
    if (!isCurrent(link, room.lobby.members[seat], current, Date.now())) return replace(ws);
    if (!hand) {
      send(ws, { type: "lobby", generation, room: lobbyView(room.lobby, playerId, reservationId) });
      return;
    }
    if (hand.clock.result) {
      send(ws, { type: "ended", result: hand.clock.result });
      return;
    }
    if (hand.kind === "playing" && !hand.clock.decision) {
      send(ws, { type: "held" });
      return;
    }
    send(ws, { type: "snapshot", generation, snapshot: this.flow.view(hand, seat) });
  }

  private async finish(before: Hand, fromAlarm = false) {
    const hand = this.store.load();
    if (!hand) throw Error("Missing hand");
    // 進行中の判断は prepareOpen で通知済み。終局への遷移は接続通知からも起こる。
    if (
      hand.kind !== "playing" &&
      (before.kind !== hand.kind || before.clock.result?.kind !== hand.clock.result?.kind)
    )
      this.publish(hand);
    const result = hand.clock.result;
    if (result?.kind === "invalid") {
      const lobby = this.room()?.lobby;
      if (!lobby?.members.B) throw Error("Missing seats");
      try {
        await releaseInvalid(
          this.env.DB,
          lobby.roomId,
          [lobby.members.A.reservationId, lobby.members.B.reservationId],
          result.at,
        );
      } catch {
        if (fromAlarm) throw new Error("Seat release unavailable");
        // DOで確定した無効を維持し、D1の応答が不明なら同じ予約IDで照合し直す。
        await this.ctx.storage.setAlarm(Date.now() + 20_000);
      }
    }
    return hand;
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
      handId: crypto.randomUUID(),
      points: [100000, 100000],
      honba: 0,
      deposits: 0,
    });
  }

  private async lobby(command: Command, at: number) {
    const { seat, type, nickname, revision } = command;
    const { playerId, reservationId, roomId } = seat;
    const member = { playerId, reservationId, nickname };
    let room = this.room();
    if (room && (await this.expire(room, at))) {
      await releaseSeat(this.env.DB, seat);
      return Response.json(null);
    }
    if (!room || !seat.confirmed) {
      // D1の予約から卓への到着までに、退室と新しい予約が先行していないか照合する。
      const active = await currentSeat(this.env.DB, playerId);
      if (active?.reservationId !== reservationId) return blocked();
      if (!room && seat.seat === "A" && !active.confirmed && seat.expiresAt > at) {
        const lobby = createLobby(roomId, member, at);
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
      if (room.lobby.status !== "waiting") return blocked();
      const step = stepLobby(room.lobby, at, { type, playerId, reservationId, revision });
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
    if (hand?.clock.result) return endedSocket(hand.clock.result);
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
    if (hand) {
      const result = await this.flow.presence(hand, at, { seat, generation: current }, "reconnect");
      const latest = await this.finish(hand);
      if (latest.clock.result) return endedSocket(latest.clock.result);
      if (result !== "accepted") return blocked(503);
    } else {
      room.generations[seat] = link.generation;
      await this.saveRoom(room);
    }
    for (const other of this.ctx.getWebSockets(seat)) replace(other);
    this.ctx.acceptWebSocket(ws, [seat]);
    ws.serializeAttachment(link);
    this.update(ws, room, this.store.load());
    return response;
  }

  fetch(request: Request) {
    const at = Date.now();
    return this.ctx.blockConcurrencyWhile(async () => {
      try {
        if (request.headers.get("Upgrade") === "websocket")
          return await this.openSocket(JSON.parse(request.headers.get("X-Table-Access")!), at);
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
      await this.finish(hand, true);
    });
  }
}
