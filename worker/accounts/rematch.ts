import { admissibleCapacity, capacityBindings, createCapacity } from "./admission.ts";
import type { Guest } from "./guests.ts";
import type { RecoveryReservation } from "./recovery.ts";
import type { GameMode } from "./seats.ts";

interface RematchDatabase {
  prepare(sql: string): {
    bind(...values: (string | number | null)[]): {
      run(): Promise<unknown>;
      first<T>(): Promise<T | null>;
    };
  };
}

type Member = { playerId: string; reservationId: string; nickname: string };

export async function rematchPair(
  db: RematchDatabase,
  { roomId, playerId, reservationId }: RecoveryReservation,
): Promise<{ mode: GameMode; members: { A: Member; B: Member } } | null> {
  const pair = await db
    .prepare(
      `SELECT a.mode, a.player_id AS host, a.reservation_id AS hostId, pa.nickname AS hostName,
              b.player_id AS visitor, b.reservation_id AS visitorId, pb.nickname AS visitorName
       FROM seat_reservations a JOIN seat_reservations b ON a.room_id = b.room_id
       JOIN players pa ON pa.player_id = a.player_id JOIN players pb ON pb.player_id = b.player_id
       WHERE a.room_id = ? AND a.seat = 'A' AND b.seat = 'B'
         AND a.confirmed = 1 AND b.confirmed = 1 AND a.mode = b.mode
         AND a.rematch_of = b.rematch_of AND b.start_host = a.reservation_id AND b.start_day IS NOT NULL
         AND ((a.player_id = ? AND a.reservation_id = ?) OR (b.player_id = ? AND b.reservation_id = ?))`,
    )
    .bind(roomId, playerId, reservationId, playerId, reservationId)
    .first<{
      mode: GameMode;
      host: string;
      hostId: string;
      hostName: string;
      visitor: string;
      visitorId: string;
      visitorName: string;
    }>();
  if (!pair) return null;
  return {
    mode: pair.mode,
    members: {
      A: { playerId: pair.host, reservationId: pair.hostId, nickname: pair.hostName },
      B: { playerId: pair.visitor, reservationId: pair.visitorId, nickname: pair.visitorName },
    },
  };
}

export type RematchState =
  | { status: "open" | "waiting" | "offered"; roomId: string; expiresAt: number; mode: GameMode }
  | { status: "started"; roomId: string }
  | { status: "closed" | "expired" | "capacity" };

// セッションは書き込み時にも検査する。同意期限と日次枠にはWorkerの受付時刻を使う。
const time = `CAST(round(unixepoch('subsec') * 1000) AS INTEGER)`;
const caller = `SELECT s.player_id, s.session_id FROM sessions s JOIN players p USING (player_id)
  WHERE s.player_id = ? AND s.session_id = ? AND s.generation = ?
    AND s.generation = p.session_generation AND s.expires_at > ${time}`;
const offer = `FROM (${caller}) me
  LEFT JOIN rematch_offers r ON r.player_a = me.player_id OR r.player_b = me.player_id
  LEFT JOIN sessions vote ON vote.session_id = r.consent_session AND vote.expires_at > ${time}
    AND vote.generation = (SELECT session_generation FROM players WHERE player_id = vote.player_id)`;

export async function rematchState(
  db: RematchDatabase,
  guest: Guest,
  previousRoom: string | null,
): Promise<RematchState | null> {
  const { playerId, sessionId, generation } = guest;
  const row = await db
    .prepare(
      `SELECT seat.room_id AS started, r.room_id AS roomId, r.expires_at AS expiresAt, r.mode,
              CASE WHEN r.expires_at <= ${time} THEN 'expired'
                   WHEN vote.session_id = me.session_id THEN 'waiting'
                   WHEN vote.player_id <> me.player_id THEN 'offered' ELSE 'open' END AS status
       ${offer}
       LEFT JOIN seat_reservations seat ON seat.player_id = me.player_id
         AND seat.rematch_of IS NOT NULL AND (? IS NULL OR seat.rematch_of = ?)`,
    )
    .bind(playerId, sessionId, generation, previousRoom, previousRoom)
    .first<{
      started: string | null;
      roomId: string | null;
      status: "open" | "waiting" | "offered" | "expired";
      expiresAt: number;
      mode: GameMode;
    }>();
  if (!row) return null;
  if (row.started) return { status: "started", roomId: row.started };
  const { roomId, status, expiresAt, mode } = row;
  if (!roomId || (previousRoom !== null && previousRoom !== roomId)) return { status: "closed" };
  if (status === "expired") return { status };
  return { roomId, status, expiresAt, mode };
}

export async function respondToRematch(
  db: RematchDatabase,
  guest: Guest,
  previousRoom: string,
  choice: "accept" | "decline",
  receivedAt: number,
): Promise<RematchState | null> {
  const { playerId, sessionId, generation } = guest;
  const until = receivedAt + 60_000;
  if (choice === "decline") {
    await db
      .prepare(
        `DELETE FROM rematch_offers WHERE room_id = ? AND expires_at > ? AND expires_at <= ?
         AND EXISTS (SELECT 1 FROM (${caller}) me WHERE me.player_id IN (player_a, player_b))`,
      )
      .bind(previousRoom, receivedAt, until, playerId, sessionId, generation)
      .run();
  } else {
    const capacity = await createCapacity(db, receivedAt);
    if (capacity) {
      const day = Math.floor(receivedAt / 86_400_000);
      const request = db
        .prepare(
          `INSERT INTO rematch_requests
           SELECT r.room_id, me.session_id, vote.player_id IS NOT NULL AND vote.player_id <> me.player_id,
                  r.player_a, r.player_b, r.mode, ?, ?, ?, ?
           ${offer}
           WHERE r.room_id = ? AND r.expires_at > ? AND r.expires_at <= ?
             AND NOT EXISTS (SELECT 1 FROM seat_reservations WHERE player_id IN (r.player_a, r.player_b))
             AND ${admissibleCapacity}`,
        )
        .bind(
          crypto.randomUUID(),
          crypto.randomUUID(),
          crypto.randomUUID(),
          day,
          playerId,
          sessionId,
          generation,
          previousRoom,
          receivedAt,
          until,
          ...capacityBindings(capacity, receivedAt, false),
        );
      try {
        await request.run();
      } catch (error) {
        if (
          !(error instanceof Error) ||
          (error.message !== "rematch capacity reached" &&
            !error.message.startsWith("D1_ERROR: rematch capacity reached: SQLITE_CONSTRAINT"))
        )
          throw error;
      }
    }
  }
  // 競合・応答消失後も新しい卓を作り直さず、本人の現在の予約を返す。
  const state = await rematchState(db, guest, previousRoom);
  if (state && "expiresAt" in state) {
    if (state.expiresAt > until) return { status: "closed" };
    if (state.expiresAt <= receivedAt) return { status: "expired" };
    if (choice === "accept" && state.status !== "waiting") return { status: "capacity" };
  }
  return state;
}
