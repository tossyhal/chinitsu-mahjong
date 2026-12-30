import {
  admissibleCapacity,
  capacityBindings,
  CapacityUnavailable,
  createCapacity,
} from "./admission.ts";
import type { Guest } from "./guests.ts";

export type GameMode = "deathmatch" | "east" | "half";

export type Reservation = {
  roomId: string;
  mode: GameMode;
  reservationId: string;
  playerId: string;
  seat: "A" | "B";
  expiresAt: number;
  confirmed: boolean;
};

export type SeatIdentity = Pick<Reservation, "playerId" | "roomId" | "seat" | "reservationId">;

export type Invite = { token: string } | { code: string };

interface SeatDatabase {
  prepare(sql: string): {
    bind(...values: (string | number | Uint8Array | null)[]): {
      first<T>(): Promise<T | null>;
    };
  };
}

const waitingTime = 30 * 60 * 1000;
const codeCount = 1_000_000;
const uniformLimit = Math.floor(2 ** 32 / codeCount) * codeCount;

function randomCode(): string {
  const sample = new Uint32Array(1);
  do {
    crypto.getRandomValues(sample);
  } while (sample[0] >= uniformLimit);
  return String(sample[0] % codeCount).padStart(6, "0");
}

async function tokenHash(token: string) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
}

const activeGuest = `EXISTS (
  SELECT 1 FROM sessions s JOIN players p ON p.player_id = s.player_id
  WHERE s.session_id = ? AND s.player_id = ? AND s.generation = ?
    AND s.generation = p.session_generation AND s.expires_at > ? AND p.nickname = ?
)`;

export async function createRoom(
  db: SeatDatabase,
  guest: Guest,
  now: number,
  mode: GameMode = "deathmatch",
): Promise<{ reservation: Reservation; token: string; code: string } | null> {
  const { playerId, sessionId, generation, nickname } = guest;
  const capacity = await createCapacity(db, now);
  if (!capacity) {
    const eligible = await db
      .prepare(
        `SELECT 1 WHERE ${activeGuest}
         AND NOT EXISTS (SELECT 1 FROM seat_reservations WHERE player_id = ?)`,
      )
      .bind(sessionId, playerId, generation, now, nickname, playerId)
      .first();
    if (!eligible) return null;
    throw new CapacityUnavailable();
  }
  const roomId = crypto.randomUUID();
  const reservationId = crypto.randomUUID();
  const expiresAt = now + waitingTime;
  for (let attempt = 0; attempt < 8; attempt++) {
    const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const hash = await tokenHash(token);
    const code = randomCode();
    const created = await db
      .prepare(
        `INSERT INTO seat_reservations
           (room_id, reservation_id, player_id, seat, expires_at, token_hash, code, mode)
         SELECT ?, ?, ?, 'A', ?, ?, ?, ? WHERE ${activeGuest} AND ${admissibleCapacity}
         ON CONFLICT DO NOTHING RETURNING reservation_id`,
      )
      .bind(
        roomId,
        reservationId,
        playerId,
        expiresAt,
        hash,
        code,
        mode,
        sessionId,
        playerId,
        generation,
        now,
        nickname,
        ...capacityBindings(capacity, now, false),
      )
      .first();
    if (created) {
      const reservation: Reservation = {
        roomId,
        mode,
        reservationId,
        playerId,
        seat: "A",
        expiresAt,
        confirmed: false,
      };
      return { reservation, token, code };
    }
    const status = await db
      .prepare(
        `SELECT EXISTS (SELECT 1 WHERE ${activeGuest}
                  AND NOT EXISTS (SELECT 1 FROM seat_reservations WHERE player_id = ?)) AS eligible,
                ${admissibleCapacity} AS available,
                EXISTS (SELECT 1 FROM seat_reservations WHERE code = ? OR token_hash = ?) AS collision`,
      )
      .bind(
        sessionId,
        playerId,
        generation,
        now,
        nickname,
        playerId,
        ...capacityBindings(capacity, now, false),
        code,
        hash,
      )
      .first<{ eligible: number; available: number; collision: number }>();
    if (!status?.eligible) return null;
    if (!status.available) throw new CapacityUnavailable();
    if (!status.collision) return null;
  }
  return null;
}

async function inviteKey(invite: Invite) {
  if ("token" in invite) {
    if (
      "code" in invite ||
      typeof invite.token !== "string" ||
      !/^[a-f0-9]{64}$/.test(invite.token)
    )
      return null;
    return { column: "token_hash", value: await tokenHash(invite.token) };
  }
  if (typeof invite.code !== "string" || !/^\d{6}$/.test(invite.code)) return null;
  return { column: "code", value: invite.code };
}

const openHost = `h.seat = 'A' AND h.confirmed = 1 AND h.expires_at > ? AND NOT EXISTS (
  SELECT 1 FROM seat_reservations b WHERE b.room_id = h.room_id AND b.seat = 'B'
)`;

export async function previewRoom(
  db: SeatDatabase,
  invite: Invite,
  now: number,
): Promise<{ roomId: string; nickname: string; expiresAt: number; mode: GameMode } | null> {
  const key = await inviteKey(invite);
  if (!key) return null;
  return db
    .prepare(
      `SELECT h.room_id AS roomId, p.nickname, h.expires_at AS expiresAt, h.mode
       FROM seat_reservations h JOIN players p ON p.player_id = h.player_id
       WHERE h.${key.column} = ? AND ${openHost}`,
    )
    .bind(key.value, now)
    .first();
}

export async function reserveSeat(
  db: SeatDatabase,
  guest: Guest,
  roomId: string,
  invite: Invite,
  now: number,
): Promise<Reservation | null> {
  const key = await inviteKey(invite);
  if (!key) return null;
  const { playerId, sessionId, generation, nickname } = guest;
  const reservationId = crypto.randomUUID();
  const row = await db
    .prepare(
      `INSERT INTO seat_reservations (room_id, reservation_id, player_id, seat, expires_at, mode)
       SELECT h.room_id, ?, ?, 'B', h.expires_at, h.mode FROM seat_reservations h
       WHERE h.room_id = ? AND h.${key.column} = ? AND ${openHost} AND ${activeGuest}
       ON CONFLICT DO NOTHING RETURNING expires_at AS expiresAt, mode`,
    )
    .bind(
      reservationId,
      playerId,
      roomId,
      key.value,
      now,
      sessionId,
      playerId,
      generation,
      now,
      nickname,
    )
    .first<{ expiresAt: number; mode: GameMode }>();
  return (
    row && {
      roomId,
      reservationId,
      playerId,
      seat: "B",
      mode: row.mode,
      expiresAt: row.expiresAt,
      confirmed: false,
    }
  );
}

export async function currentSeat(db: SeatDatabase, playerId: string): Promise<Reservation | null> {
  const row = await db
    .prepare(
      `SELECT room_id AS roomId, reservation_id AS reservationId, player_id AS playerId,
              seat, expires_at AS expiresAt, confirmed, mode
       FROM seat_reservations WHERE player_id = ?`,
    )
    .bind(playerId)
    .first<Omit<Reservation, "confirmed"> & { confirmed: number }>();
  return row && { ...row, confirmed: row.confirmed === 1 };
}

export async function roomHasSeats(db: SeatDatabase, roomId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 FROM seat_reservations WHERE room_id = ? LIMIT 1")
    .bind(roomId)
    .first();
  return row !== null;
}

const sameSeat = "player_id = ? AND room_id = ? AND seat = ? AND reservation_id = ?";

export async function currentHostCode(
  db: SeatDatabase,
  guest: Guest,
  reservation: Reservation,
  now: number,
): Promise<string | null> {
  if (reservation.playerId !== guest.playerId || reservation.seat !== "A") return null;
  const { playerId, roomId, seat, reservationId } = reservation;
  const row = await db
    .prepare(
      `SELECT code FROM seat_reservations WHERE ${sameSeat}
       AND confirmed = 1 AND expires_at > ? AND ${activeGuest}`,
    )
    .bind(
      playerId,
      roomId,
      seat,
      reservationId,
      now,
      guest.sessionId,
      guest.playerId,
      guest.generation,
      now,
      guest.nickname,
    )
    .first<{ code: string }>();
  return row?.code ?? null;
}

export async function confirmSeat(db: SeatDatabase, reservation: SeatIdentity): Promise<boolean> {
  const { playerId, roomId, seat, reservationId } = reservation;
  const row = await db
    .prepare(
      `UPDATE seat_reservations SET confirmed = 1 WHERE ${sameSeat} RETURNING reservation_id`,
    )
    .bind(playerId, roomId, seat, reservationId)
    .first();
  return row !== null;
}

export async function releaseSeat(db: SeatDatabase, reservation: SeatIdentity): Promise<boolean> {
  const { playerId, roomId, seat, reservationId } = reservation;
  const row = await db
    .prepare(`DELETE FROM seat_reservations WHERE ${sameSeat} RETURNING reservation_id`)
    .bind(playerId, roomId, seat, reservationId)
    .first();
  return row !== null;
}
