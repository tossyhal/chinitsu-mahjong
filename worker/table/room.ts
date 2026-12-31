import { DurableObject } from "cloudflare:workers";
import wasm from "../../engine-wasm/target/wasm32-unknown-unknown/release/chinitsu_engine_wasm.wasm";
import { createTableEngine } from "./round-engine.ts";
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
  admitResume,
  advanceResumeWindow,
  readResumeWindow,
  resolveDisconnect,
} from "../accounts/resume-receipts.ts";
import {
  contradictsReceipts,
  readAbsences,
  recordAbsences,
} from "../accounts/absence-observations.ts";
import {
  activeSeatSession,
  commitSeatLogin,
  reconcileSeatLogin,
  type SeatLogin,
} from "../accounts/passkeys.ts";
import { issueDeletionChallenge, requestDeletion } from "../accounts/deletion.ts";
import { completeMatch, ensureCleanupAlarm } from "./completion.ts";
import { createClock, mayAdmitResume, shouldMarkFailedResume, type Seat } from "./deadlines.ts";
import { deliveryTarget } from "./delivery.ts";
import { createHandFlow, unpresented, type Hand } from "./hand.ts";
import { createHandStorage } from "./hand-storage.ts";
import { resumeHand } from "./hand-recovery.ts";
import {
  admissionClosed,
  admissionHeader,
  tableAccessHeader,
  tableRoute,
  type DeletionCommand,
  type LobbyCommand,
  type TableAccess,
  type WaitingAction,
} from "./ingress.ts";
import { createLobby, lobbyView, stepLobby, type Lobby } from "./lobby.ts";
import { chooseRandom } from "./random.ts";
import {
  acceptsMessage,
  endedSocket,
  isCurrent,
  type Attachment,
  type Notice,
  type ServerMessage,
} from "./transport.ts";

const engine = createTableEngine(wasm);
const seats = ["A", "B"] as const;
type Room = { lobby: Lobby; generations: Record<Seat, number>; login?: SeatLogin };
type WindowSeat = {
  playerId: string;
  reservationId: string;
  roomId: string;
  seat: Seat;
  matchId: string;
  generation: number;
  disconnectedAt: number;
};
type ResumeWindow = { earlier: WindowSeat; later: WindowSeat; version: number };

function windowPeer(seat: WindowSeat) {
  return {
    reservationId: seat.reservationId,
    generation: seat.generation,
    disconnectedAt: seat.disconnectedAt,
  };
}

function absenceKey({ matchId, connections }: Hand["clock"], seat: Seat) {
  const { generation, disconnectedAt } = connections[seat];
  return `${matchId}:${generation}:${disconnectedAt}`;
}

function handGeneration(hand: Hand | null, room: Room, seat: Seat) {
  return hand?.clock.connections[seat].generation ?? room.generations[seat];
}

function blocked(status = 409) {
  return new Response(null, { status });
}
function send(ws: WebSocket, message: ServerMessage) {
  if (ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(message));
    return true;
  } catch {
    ws.close(1011, "resync");
    return false;
  }
}
function attachment(ws: WebSocket): Attachment & {
  lobbyRevision?: number;
  lobbyReady?: Lobby["ready"];
  connectionId?: string;
} {
  return ws.deserializeAttachment();
}
function replace(ws: WebSocket) {
  send(ws, { type: "replaced" });
  ws.close(4001, "replaced");
}

// 同じWorkerで試遊とβを切り替えても休止側の名前空間を残し、別のD1には接続させない。
export class InactiveTable extends DurableObject {}

export class GameTable extends DurableObject<{ DB: D1Database; CHINITSU_BETA?: string }> {
  private store = createHandStorage(this.ctx.storage, Date.now, async () => (hand) => {
    this.publish(hand);
  });
  private flow = createHandFlow(
    engine,
    {
      ...this.store,
      ...(this.beta() ? { resolveDisconnect: (hand: Hand) => this.resolveDisconnect(hand) } : {}),
    },
    Date.now,
    (intervalId, at) => {
      // 新規受付用の集計を待って、進行卓の配牌や切断判定を遅らせない。
      this.ctx.waitUntil(
        this.reserveNext(intervalId, at).catch(() => {
          console.warn("Next hand reservation unavailable");
        }),
      );
    },
  );

  // D1の記録と照合し終えた切断。卓を再起動すると照合し直す。
  private checkedAbsences: Partial<Record<Seat, string>> = {};

  private beta() {
    return this.env.CHINITSU_BETA === "public" || this.env.CHINITSU_BETA === "restricted";
  }

  private async resolveDisconnect(hand: Hand): Promise<Hand> {
    const end = hand.clock.result;
    if (!this.beta()) return hand;
    if (end?.kind === "invalid" && end.reason === "bothMissing") {
      const pair = this.resumeWindow(hand, end.at);
      if (pair)
        await resolveDisconnect(this.env.DB, {
          ...pair.earlier,
          at: end.at,
          bothMissing: windowPeer(pair.later),
        });
      return hand;
    }
    if (end?.kind !== "disconnect") return hand;
    const room = this.room();
    const member = room?.lobby.members[end.loser];
    const connection = hand.clock.connections[end.loser];
    if (!room || !member || connection.disconnectedAt === null)
      throw Error("Missing disconnect seat");
    // Preserve the observed single-seat deadline before awaiting its D1 fence.
    const saved = this.store.load();
    const loser = saved?.clock.connections[end.loser];
    const other = saved?.clock.connections[end.loser === "A" ? "B" : "A"];
    if (
      saved &&
      !saved.pendingPresence &&
      !saved.clock.result &&
      loser?.generation === connection.generation &&
      loser.disconnectedAt === connection.disconnectedAt &&
      end.at === connection.disconnectedAt + 60_000 &&
      other?.disconnectedAt === null &&
      !other.resumePending
    )
      await this.savePresenceHold(saved, { kind: "alarm", at: end.at });
    // 復帰の確定に失敗した席は敗北しない。それ以外は照合前に敗北を確定しない。
    if (
      !connection.failedResume &&
      this.checkedAbsences[end.loser] !== absenceKey(hand.clock, end.loser)
    )
      throw Error("Unchecked disconnect time");
    const result = await resolveDisconnect(this.env.DB, {
      playerId: member.playerId,
      reservationId: member.reservationId,
      roomId: room.lobby.roomId,
      seat: end.loser,
      matchId: hand.clock.matchId,
      generation: connection.generation,
      disconnectedAt: connection.disconnectedAt,
      at: end.at,
    });
    if (result === "clear") return hand;
    if (result !== "protected") throw Error("Unresolved disconnect");
    return {
      ...hand,
      clock: {
        ...hand.clock,
        result: { kind: "invalid", reason: "serviceFailure", at: end.at },
      },
    };
  }

  private async restorePendingResumes(hand: Hand | null) {
    if (!hand || hand.clock.result) return hand;
    let connections = hand.clock.connections;
    for (const seat of seats) {
      const connection = connections[seat];
      if (typeof connection.resumePending !== "object") continue;
      const { resumePending, ...current } = connection;
      connections = {
        ...connections,
        [seat]: { ...current, disconnectedAt: resumePending.disconnectedAt, failedResume: true },
      };
    }
    if (connections === hand.clock.connections) return hand;
    const restored = { ...hand, clock: { ...hand.clock, connections } };
    await this.store.save(restored);
    return restored;
  }

  private resumeWindow(hand: Hand, at: number) {
    const { A, B } = hand.clock.connections;
    if (A.disconnectedAt === null || B.disconnectedAt === null) return null;
    const earlier: Seat = A.disconnectedAt < B.disconnectedAt ? "A" : "B";
    const later: Seat = earlier === "A" ? "B" : "A";
    const first = hand.clock.connections[earlier];
    const second = hand.clock.connections[later];
    const a = first.disconnectedAt!;
    const b = second.disconnectedAt!;
    if (b >= a + 60_000 || a + 60_000 >= b + 10_000 || at < a + 60_000) return null;
    const room = this.room();
    const firstMember = room?.lobby.members[earlier];
    const secondMember = room?.lobby.members[later];
    if (!room || room.lobby.status !== "starting" || !firstMember || !secondMember)
      throw Error("Missing decisive seat");
    const key = (seat: Seat, member: NonNullable<typeof firstMember>, disconnectedAt: number) => ({
      playerId: member.playerId,
      reservationId: member.reservationId,
      roomId: room.lobby.roomId,
      seat,
      matchId: hand.clock.matchId,
      generation: hand.clock.connections[seat].generation,
      disconnectedAt,
    });
    return { earlier: key(earlier, firstMember, a), later: key(later, secondMember, b) };
  }

  private async priorPresence(
    hand: Hand | null,
    at: number,
    socket = false,
  ): Promise<false | true | ResumeWindow> {
    if (!this.beta() || !hand || hand.clock.result) return false;
    const pending = hand.pendingPresence;
    if (pending) {
      if (pending.at > at) throw Error("Future pending presence");
      const original = { ...hand };
      delete original.pendingPresence;
      if (pending.kind === "close")
        await this.flow.presence(original, pending.at, pending, "disconnect");
      else await this.flow.alarm(original, pending.at, true);
      if (!this.store.load()?.clock.result) throw Error("Unresolved pending presence");
      const notice = await this.finish(hand);
      if (!notice || notice.type === "pending" || notice.releaseUnconfirmed)
        throw Error("Pending presence completion incomplete");
      return true;
    }
    const pair = this.resumeWindow(hand, at);
    if (!pair) return false;
    const { earlier, later } = pair;
    const { receivedAt, version } = await readResumeWindow(this.env.DB, {
      ...later,
      peer: windowPeer(earlier),
    });
    if (!Number.isSafeInteger(version) || version < 0) throw Error("Invalid resume window version");
    if (receivedAt === null) {
      if (at >= later.disconnectedAt + 10_000)
        await resolveDisconnect(this.env.DB, {
          ...earlier,
          at: later.disconnectedAt + 10_000,
          bothMissing: windowPeer(later),
        });
      else if (socket) return { ...pair, version };
      else
        await advanceResumeWindow(this.env.DB, {
          ...earlier,
          at,
          peer: windowPeer(later),
          windowVersion: version,
        });
      return false;
    }
    if (
      !Number.isSafeInteger(receivedAt) ||
      receivedAt > at ||
      receivedAt < later.disconnectedAt ||
      receivedAt >= later.disconnectedAt + 10_000 ||
      receivedAt - earlier.disconnectedAt < 60_000
    )
      throw Error("Invalid decisive resume time");
    await resolveDisconnect(this.env.DB, {
      ...earlier,
      at: receivedAt,
      decisive: windowPeer(later),
    });
    await this.flow.presence(
      hand,
      receivedAt,
      { seat: later.seat, generation: later.generation },
      "reconnect",
      true,
    );
    if (!this.store.load()?.clock.result) throw Error("Unresolved decisive resume");
    const notice = await this.finish(hand);
    if (!notice || notice.type === "pending" || notice.releaseUnconfirmed)
      throw Error("Decisive completion incomplete");
    return true;
  }

  private async preparePresence(
    at: number,
    socket = false,
    stored = this.store.load(),
    closing?: Seat,
  ) {
    const saved = await this.correctAbsences(stored, at, socket, closing);
    if (saved === "ended") return { hand: stored, prior: true as const };
    const prior = await this.priorPresence(saved, at, socket);
    if (prior) return { hand: saved, prior };
    const hand = await this.restorePendingResumes(saved);
    return {
      hand,
      prior: hand === saved ? false : await this.priorPresence(hand, at, socket),
    };
  }

  private connected(seat: Seat, generation: number) {
    return this.ctx
      .getWebSockets(seat)
      .some((ws) => ws.readyState === WebSocket.OPEN && attachment(ws)?.generation === generation);
  }

  private absenceSeat(room: Room | undefined, seat: Seat, generation: number) {
    const member = room?.lobby.members[seat];
    if (!member) throw Error("Missing absence seat");
    return { seat, generation, playerId: member.playerId, reservationId: member.reservationId };
  }

  // 卓の保存に失敗すると出力ゲートがD1への送信も止め得るため、保存より先に送信を始める。
  private async withAbsence<T>(
    hand: Hand,
    seat: Seat,
    at: number,
    save: () => Promise<T>,
  ): Promise<T> {
    if (!this.beta()) return save();
    const room = this.room();
    const { matchId, connections } = hand.clock;
    const recording = recordAbsences(this.env.DB, {
      roomId: room?.lobby.roomId ?? "",
      matchId,
      observations: [
        { ...this.absenceSeat(room, seat, connections[seat].generation), observedAt: at },
      ],
    }).then(
      () => {},
      () => console.warn("Absence observation unavailable"),
    );
    try {
      return await save();
    } catch (error) {
      await recording;
      throw error;
    }
  }

  // 卓に保存できなかった切断時刻をD1の記録で補う。両席の接続中はD1を読まない。
  private async correctAbsences(
    hand: Hand | null,
    at: number,
    socket: boolean,
    closing?: Seat,
  ): Promise<Hand | null | "ended"> {
    if (!this.beta() || !hand || hand.clock.result) return hand;
    const { matchId, connections } = hand.clock;
    const pending = hand.pendingPresence;
    const absent = seats.filter(
      (seat) =>
        seat !== closing &&
        (connections[seat].disconnectedAt !== null ||
          !this.connected(seat, connections[seat].generation)),
    );
    const unchecked = absent.filter(
      (seat) =>
        typeof connections[seat].resumePending !== "object" &&
        (!pending || connections[seat].disconnectedAt !== null) &&
        this.checkedAbsences[seat] !== absenceKey(hand.clock, seat),
    );
    if (!unchecked.length) return hand;
    const room = this.room();
    const roomId = room?.lobby.roomId ?? "";
    let times: Awaited<ReturnType<typeof readAbsences>>;
    try {
      times = await readAbsences(this.env.DB, {
        roomId,
        matchId,
        seats: unchecked.map((seat) => this.absenceSeat(room, seat, connections[seat].generation)),
      });
    } catch (error) {
      // 片側の不在は後の照合でも時刻を直せる。未照合のまま敗北は確定しない。
      if (!socket && (pending || absent.length === 1)) return hand;
      throw error;
    }
    const next = { ...connections };
    for (const seat of unchecked) {
      const { generation, disconnectedAt, resumePending, failedResume } = connections[seat];
      const seen = times[seat];
      if (seen === undefined || seen > at || (disconnectedAt !== null && disconnectedAt <= seen))
        continue;
      next[seat] = {
        generation,
        disconnectedAt: seen,
        ...(resumePending || failedResume ? { failedResume: true as const } : {}),
      };
    }
    let current = hand;
    if (unchecked.some((seat) => next[seat] !== connections[seat])) {
      current = { ...hand, clock: { ...hand.clock, connections: next } };
      const absences = seats.map((seat) => {
        const { disconnectedAt, resumePending } = next[seat];
        return typeof resumePending === "object" ? resumePending.disconnectedAt : disconnectedAt;
      });
      const [a, b] = absences;
      const due = Math.min(...absences.filter((time) => time !== null)) + 60_000;
      if (pending?.kind === "alarm")
        current.pendingPresence = { kind: "alarm", at: Math.min(pending.at, due) };
      // 先の席の期限まで相手が接続していたか、別の時計で受け付けた復帰が有効だったかは
      // 立証できない。敗北を記録せず、障害による無効とする。
      if (
        (a !== null && b !== null && Math.abs(a - b) >= 60_000) ||
        (await contradictsReceipts(this.env.DB, {
          matchId,
          seats: seats.map((seat) => ({
            ...this.absenceSeat(room, seat, next[seat].generation),
            disconnectedAt: next[seat].disconnectedAt,
          })),
        }))
      ) {
        await this.flow.interrupt(hand, Math.min(at, due));
        const notice = await this.finish(hand);
        if (!notice || notice.type === "pending" || notice.releaseUnconfirmed)
          throw Error("Interrupted completion incomplete");
        return "ended";
      }
    }
    for (const seat of unchecked)
      if (next[seat].disconnectedAt !== null)
        this.checkedAbsences[seat] = absenceKey(current.clock, seat);
    if (current !== hand) {
      try {
        await this.store.save(current);
      } catch (error) {
        // 復帰の受付は卓を保存できなくても、訂正した時刻でD1に残す。
        if (socket) return current;
        throw error;
      }
    }
    return current;
  }

  private async savePresenceHold(
    hand: Hand,
    pendingPresence: NonNullable<Hand["pendingPresence"]>,
  ) {
    const held = { ...hand, pendingPresence };
    try {
      await this.store.save(held);
    } catch (error) {
      try {
        if (JSON.stringify(this.store.load()) === JSON.stringify(hand)) await this.store.save(held);
      } catch {
        // Preserve the original save failure when reconciliation also fails.
      }
      throw error;
    }
  }

  private async holdClose(hand: Hand, at: number, link: Attachment) {
    if (!this.beta() || hand.clock.result || unpresented(hand)) return;
    const self = hand.clock.connections[link.seat];
    const peer = hand.clock.connections[link.seat === "A" ? "B" : "A"];
    if (
      self.generation !== link.generation ||
      self.disconnectedAt !== null ||
      self.resumePending ||
      peer.disconnectedAt === null ||
      at - peer.disconnectedAt < 60_000
    )
      return;
    await this.savePresenceHold(hand, {
      kind: "close",
      seat: link.seat,
      generation: link.generation,
      at,
    });
  }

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
    if (this.beta() && ws.readyState !== WebSocket.OPEN) return;
    const link = attachment(ws);
    if (this.beta() && !link) {
      ws.close(1011, "resync");
      return;
    }
    const { seat, generation, playerId, reservationId } = link;
    const current = handGeneration(hand, room, seat);
    if (!isCurrent(link, room.lobby.members[seat], current, Date.now())) return replace(ws);
    if (!hand) {
      const connectionId = link.connectionId ?? crypto.randomUUID();
      if (!link.connectionId) ws.serializeAttachment({ ...link, connectionId });
      if (
        send(ws, {
          type: "lobby",
          generation,
          connectionId,
          room: lobbyView(room.lobby, playerId, reservationId),
        })
      )
        ws.serializeAttachment({
          ...link,
          connectionId,
          lobbyRevision: room.lobby.revision,
          lobbyReady: { ...room.lobby.ready },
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
    const target = deliveryTarget(before, hand);
    if (target === "all") this.publish(hand);
    else if (target !== null) {
      const room = this.room();
      if (room) for (const ws of this.ctx.getWebSockets(target)) this.update(ws, room, hand);
    }
    if (!hand.clock.result) return null;
    return completeMatch(
      {
        db: this.env.DB,
        storage: this.ctx.storage,
        store: this.store,
        publish: (notice) => this.publish(hand, notice),
      },
      hand,
      this.room()?.lobby,
      this.flow,
      source,
    );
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
    await ensureCleanupAlarm(this.ctx.storage, room.lobby.expiresAt);
    await this.clearSeats(room.lobby);
    // 退出を保存した直後に解放が失敗した席は、すでに members にいない。
    if (arriving && room.lobby.members[arriving.seat]?.reservationId !== arriving.reservationId)
      await releaseSeat(this.env.DB, arriving);
    for (const ws of this.ctx.getWebSockets()) ws.close(1000, "closed");
    if (!(await roomHasSeats(this.env.DB, room.lobby.roomId))) await this.store.deleteTableData();
    return true;
  }

  private online(room: Room, seat: Seat, generation: number, at: number) {
    return this.ctx.getWebSockets(seat).some((ws) => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      const link = attachment(ws);
      return (!this.beta() || !!link) && isCurrent(link, room.lobby.members[seat], generation, at);
    });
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
        if (
          sockets.some(
            (ws) =>
              (!this.beta() || ws.readyState === WebSocket.OPEN) &&
              attachment(ws)?.generation === generation,
          )
        )
          continue;
        // 同期応答を失った場合、読み戻した世代だけを根拠に旧接続を失効させない。
        await this.ctx.storage.sync();
        const missing = hand;
        await this.withAbsence(missing, seat, at, () =>
          this.flow.presence(missing, at, { seat, generation }, "missingSocket"),
        );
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
      const pending = this.ctx.getWebSockets().filter((ws) => {
        if (ws.readyState !== WebSocket.OPEN) return false;
        const link = attachment(ws);
        return (
          link.lobbyRevision !== lobby.revision ||
          link.lobbyReady?.A !== lobby.ready.A ||
          link.lobbyReady?.B !== lobby.ready.B
        );
      });
      if (pending.length) {
        await this.ctx.storage.sync();
        for (const ws of pending) this.update(ws, room, null);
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
      const status = await resumeHand(this.store, this.flow, at);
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

  private async lobby(command: LobbyCommand, at: number) {
    const { seat, type } = command;
    const { playerId, reservationId, roomId } = seat;
    let room = this.room();
    let roomSynced = false;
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
        roomSynced = true;
      } else if (room && seat.seat === "B" && !active.confirmed) {
        const step = stepLobby(room.lobby, at, { type: "join", member });
        if (step.kind === "accepted") {
          room.lobby = step.lobby;
          await this.saveRoom(room);
          roomSynced = true;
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
          return new Response(null, {
            status: 503,
            headers: { [admissionHeader]: admissionClosed },
          });
      }
      room.lobby = step.lobby;
      if (step.kind !== "ignored") {
        await this.saveRoom(room);
        roomSynced = true;
      }
      if (type === "leave") {
        if (step.kind === "deleted") await this.expire(room, at);
        else {
          await releaseSeat(this.env.DB, seat);
          this.publish(null);
        }
        return Response.json(null);
      }
    }
    if (!roomSynced) await this.ctx.storage.sync();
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

  private async reconcileLogin(at: number, room = this.room()) {
    if (room?.login) {
      const result = await reconcileSeatLogin(this.env.DB, room.login);
      await this.completeLogin(room, room.login, result === "committed", at, true);
      return this.room();
    }
    return room;
  }

  private async openSocket(
    access: TableAccess,
    at: number,
    window?: ResumeWindow,
    prepared?: Hand | null,
  ) {
    const room = this.room();
    if (!room || (!window && (await this.expire(room, at)))) return blocked();
    const beta = this.beta();
    if (!beta && !(await activeSeatSession(this.env.DB, access, at))) return blocked(403);
    const { seat, previous, ...identity } = access;
    const hand = prepared === undefined ? this.store.load() : prepared;
    const current = handGeneration(hand, room, seat);
    if (
      !isCurrent(
        { ...identity, seat, generation: current, windowAt: at, count: 0 },
        room.lobby.members[seat],
        current,
        at,
      )
    )
      return blocked(403);
    const admit = !!(
      beta &&
      hand &&
      (previous === null || previous === current) &&
      !this.online(room, seat, current, at) &&
      mayAdmitResume(hand.clock, at, seat, current)
    );
    const crossing = window && seat === window.later.seat ? windowPeer(window.earlier) : undefined;
    if (window && !admit && (previous === null || previous === current)) return blocked();
    // The receipt is the authorization check for an eligible beta resume.
    const authorized = admit
      ? await admitResume(this.env.DB, {
          playerId: identity.playerId,
          reservationId: identity.reservationId,
          roomId: room.lobby.roomId,
          seat,
          matchId: hand!.clock.matchId,
          generation: current,
          sessionId: identity.sessionId,
          sessionGeneration: identity.sessionGeneration,
          disconnectedAt: hand!.clock.connections[seat].disconnectedAt,
          receivedAt: at,
          ...(crossing ? { peer: crossing } : {}),
          ...(window ? { windowVersion: window.version } : {}),
        })
      : !beta || (await activeSeatSession(this.env.DB, access, at));
    if (authorized === false) return blocked(403);
    if (authorized !== true) return blocked(503);
    if (window && crossing && admit)
      await resolveDisconnect(this.env.DB, {
        ...window.earlier,
        at,
        decisive: windowPeer(window.later),
      });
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
    let checked = hand;
    let reconnectStarted = false;
    try {
      let notice: Notice | null = null;
      if (hand) {
        checked = await this.reconcileSockets(hand, at);
        reconnectStarted = true;
        const result = await this.flow.presence(
          checked,
          at,
          { seat, generation: current },
          "reconnect",
          admit,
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
      const latest = this.store.load();
      if (admit && !notice) {
        if (
          !latest ||
          !isCurrent(
            link,
            room.lobby.members[seat],
            latest.clock.connections[seat].generation,
            Date.now(),
          )
        )
          throw Error("Resume no longer current");
        const message = JSON.stringify({
          type: "snapshot",
          generation: link.generation,
          snapshot: this.flow.view(latest, seat),
        });
        // The output gate holds this queued snapshot until the confirmation is durable.
        this.store.confirmResume(latest, seat, link.generation, () => {
          if (ws.readyState !== WebSocket.OPEN) throw Error("Socket unavailable");
          ws.send(message);
        });
        return response;
      }
      this.update(ws, room, latest, notice ?? undefined);
      return response;
    } catch {
      try {
        ws.close(1011, "resync");
      } catch {
        // The socket may not have been accepted.
      }
      try {
        if (hand && checked) {
          const saved = this.store.load();
          if (
            saved &&
            !beta &&
            shouldMarkFailedResume(saved.clock, checked.clock, at, seat, current)
          ) {
            const connection = saved.clock.connections[seat];
            await this.store.save({
              ...saved,
              clock: {
                ...saved.clock,
                connections: {
                  ...saved.clock.connections,
                  [seat]: { ...connection, failedResume: true },
                },
              },
            });
          } else if (
            reconnectStarted &&
            saved &&
            !saved.clock.result &&
            saved.clock.matchId === hand.clock.matchId &&
            saved.clock.connections[seat].generation === current + 1 &&
            saved.clock.connections[seat].disconnectedAt === null
          ) {
            if (typeof saved.clock.connections[seat].resumePending === "object")
              await this.restorePendingResumes(saved);
            else {
              const reconciled = await this.reconcileSockets(saved, Date.now());
              if (reconciled.clock.result) await this.finish(saved);
            }
          }
        }
      } catch {
        // Keep the original failure from retrying socket reconciliation in this request.
      }
      return blocked(503);
    }
  }

  fetch(request: Request) {
    const at = Date.now();
    return this.ctx.blockConcurrencyWhile(async () => {
      try {
        const route = tableRoute(request);
        let window: ResumeWindow | undefined;
        let prepared: Hand | null | undefined;
        if (this.beta()) {
          const { hand, prior } = await this.preparePresence(at, route === "socket");
          if (prior === true)
            return route === "recover" ? new Response(null, { status: 204 }) : blocked();
          if (prior) window = prior;
          prepared = hand;
          if (route === "socket" && this.room()?.login) return blocked(503);
        }
        await this.reconcileLogin(at);
        if (route === "deletion") return await this.deletion(await request.json<DeletionCommand>());
        if (route === "login") return await this.login(await request.json<SeatLogin>(), at);
        if (route === "socket")
          return await this.openSocket(
            JSON.parse(request.headers.get(tableAccessHeader)!),
            at,
            window,
            prepared,
          );
        if (route === "recover") {
          await this.recover(await request.json<RecoveryReservation>(), at);
          return new Response(null, { status: 204 });
        }
        return await this.lobby(await request.json<LobbyCommand>(), at);
      } catch {
        return blocked(503);
      }
    });
  }

  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    const at = Date.now();
    return this.ctx.blockConcurrencyWhile(async () => {
      try {
        const beta = this.beta();
        const link = attachment(ws);
        if (beta && !link) {
          ws.close(1008, "limit");
          return;
        }
        if (!acceptsMessage(link, data, at) || typeof data !== "string") {
          ws.close(1008, "limit");
          return;
        }
        ws.serializeAttachment(link);
        const saved = beta ? this.store.load() : null;
        const beforeLogin = beta ? this.room() : undefined;
        if (beta && saved && beforeLogin) {
          const connection = saved.clock.connections[link.seat];
          if (
            !connection ||
            connection.disconnectedAt !== null ||
            !isCurrent(link, beforeLogin.lobby.members[link.seat], connection.generation, at)
          )
            return replace(ws);
        }
        const prepared = beta ? await this.preparePresence(at, false, saved) : null;
        if (prepared?.prior) return;
        let hand = prepared?.hand ?? null;
        // 権限照合前の入力は未処理と断定できる。保存の成否が不明な held と区別する。
        let loginPending = false;
        let room;
        try {
          const currentRoom = beta ? beforeLogin : this.room();
          loginPending = !!currentRoom?.login;
          room = await this.reconcileLogin(at, currentRoom);
        } catch {
          send(ws, { type: "rejected" });
          return;
        }
        if (!beta || loginPending) hand = this.store.load();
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
      const beta = this.beta();
      const link = attachment(ws);
      if (beta && !link) return;
      const saved = beta ? this.store.load() : null;
      const beforeLogin = this.room();
      if (beta && saved && beforeLogin) {
        const connection = saved.clock.connections[link.seat];
        const member = beforeLogin.lobby.members[link.seat];
        if (
          !connection ||
          connection.disconnectedAt !== null ||
          connection.generation !== link.generation ||
          !member ||
          member.playerId !== link.playerId ||
          member.reservationId !== link.reservationId ||
          (member.sessionGeneration !== undefined &&
            member.sessionGeneration !== link.sessionGeneration)
        )
          return;
      }
      const close = () => this.closeSeat(link, at, saved, beforeLogin);
      if (beta && saved && beforeLogin && !saved.clock.result)
        await this.withAbsence(saved, link.seat, at, close);
      else await close();
    });
  }

  private async closeSeat(
    link: Attachment,
    at: number,
    saved: Hand | null,
    beforeLogin: Room | undefined,
  ) {
    const beta = this.beta();
    const prepared = beta ? await this.preparePresence(at, false, saved, link.seat) : null;
    if (prepared?.prior) return;
    let hand = prepared?.hand ?? null;
    const loginPending = !!beforeLogin?.login;
    const room = await this.reconcileLogin(at, beforeLogin);
    if (!beta || loginPending) hand = this.store.load();
    if (!hand || hand.clock.result || !room) return;
    const member = room.lobby.members[link.seat];
    if (
      hand.clock.connections[link.seat].generation !== link.generation ||
      (member?.sessionGeneration !== undefined &&
        member.sessionGeneration !== link.sessionGeneration)
    )
      return;
    if (beta) await this.holdClose(hand, at, link);
    await this.reconcileSockets(hand, at, link);
    await this.finish(hand);
  }

  webSocketError(ws: WebSocket) {
    return this.webSocketClose(ws);
  }

  alarm() {
    const at = Date.now();
    return this.ctx.blockConcurrencyWhile(async () => {
      const beta = this.beta();
      const prepared = beta ? await this.preparePresence(at) : null;
      if (prepared?.prior) return;
      let saved = prepared?.hand ?? null;
      const beforeLogin = this.room();
      const loginPending = !!beforeLogin?.login;
      const room = await this.reconcileLogin(at, beforeLogin);
      if (!room || (await this.expire(room, at))) return;
      if (room.lobby.status === "waiting") {
        await this.ctx.storage.setAlarm(room.lobby.expiresAt);
        return;
      }
      if (!beta || loginPending) saved = this.store.load();
      if (!saved) {
        await this.start(room);
        return;
      }
      const hand = await this.reconcileSockets(saved, at);
      const result = await this.flow.alarm(hand, at);
      if (result === "ignored" || result === "held") await resumeHand(this.store, this.flow);
      await this.finish(saved);
    });
  }
}
