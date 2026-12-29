import { admissibleCapacity, capacityBindings, createCapacity } from "./admission.ts";
import type { Guest } from "./guests.ts";
import type { GameMode } from "./seats.ts";

interface RematchDatabase {
  prepare(sql: string): {
    bind(...values: (string | number | null)[]): {
      run(): Promise<unknown>;
      first<T>(): Promise<T | null>;
    };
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
       LEFT JOIN seat_reservations seat ON seat.player_id = me.player_id AND seat.rematch_of = ?`,
    )
    .bind(playerId, sessionId, generation, previousRoom)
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
      await db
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
        )
        .run();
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
