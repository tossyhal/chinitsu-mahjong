import { newSession, type Guest } from "./guests.ts";
import type { Reservation } from "./seats.ts";

export type NewPasskey = {
  id: string;
  publicKey: Uint8Array;
  counter: number;
  userHandle: string;
};

export type StoredPasskey = NewPasskey & { playerId: string; generation: number };

export type SeatLogin = {
  playerId: string;
  roomId: string;
  reservationId: string;
  seat: "A" | "B";
  generation: number;
  sessionId: string;
};

interface PasskeyDatabase {
  prepare(sql: string): {
    bind(...values: (string | number | Uint8Array | null)[]): {
      first<T>(): Promise<T | null>;
    };
  };
}

export async function findPasskey(db: PasskeyDatabase, id: string): Promise<StoredPasskey | null> {
  const row = await db
    .prepare(
      `SELECT k.credential_id AS id, k.public_key AS publicKey, k.counter, u.user_handle AS userHandle,
              k.player_id AS playerId, p.session_generation AS generation
       FROM passkeys k JOIN passkey_users u ON u.player_id = k.player_id
       JOIN players p ON p.player_id = k.player_id WHERE k.credential_id = ?`,
    )
    .bind(id)
    .first<Omit<StoredPasskey, "publicKey"> & { publicKey: Uint8Array | number[] }>();
  return row && { ...row, publicKey: new Uint8Array(row.publicKey) };
}

export async function hasPasskey(db: PasskeyDatabase, guest: Guest): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 FROM passkeys WHERE player_id = ? LIMIT 1")
    .bind(guest.playerId)
    .first();
  return row !== null;
}

const activeSource = `EXISTS (
  SELECT 1 FROM sessions s JOIN players owner ON owner.player_id = s.player_id
  WHERE s.session_id = ? AND s.player_id = ? AND s.generation = ?
    AND owner.session_generation = s.generation AND s.expires_at > ?
    AND NOT EXISTS (SELECT 1 FROM seat_reservations WHERE player_id = s.player_id)
)`;

const returningGuest = `RETURNING player_id AS playerId, nickname, nickname_version AS nicknameVersion,
                                  session_id AS sessionId, generation, expires_at AS expiresAt`;

// 認証操作は完了済み。卓へ未達でも切断猶予より前に再認証できるようにする。
const seatLoginLifetime = 5_000;

export async function registerPasskey(
  db: PasskeyDatabase,
  guest: Guest,
  key: NewPasskey,
  now: number,
): Promise<{ guest: Guest; cookie: string } | null> {
  const { sessionId, expiresAt, hash, cookie } = await newSession(now);
  const registered = await db
    .prepare(
      `INSERT INTO passkey_sessions
         (action, player_id, nickname, nickname_version, generation, session_id, expires_at,
          token_hash, credential_id, user_handle, public_key, counter)
       SELECT 'register', p.player_id, p.nickname, p.nickname_version, p.session_generation + 1,
              ?, ?, ?, ?, ?, ?, ? FROM players p
       WHERE p.player_id = ? AND ${activeSource}
         AND NOT EXISTS (SELECT 1 FROM passkey_users WHERE player_id = p.player_id OR user_handle = ?)
         AND NOT EXISTS (SELECT 1 FROM passkeys WHERE credential_id = ?)
       ${returningGuest}`,
    )
    .bind(
      sessionId,
      expiresAt,
      hash,
      key.id,
      key.userHandle,
      key.publicKey,
      key.counter,
      guest.playerId,
      guest.sessionId,
      guest.playerId,
      guest.generation,
      now,
      key.userHandle,
      key.id,
    )
    .first<Guest>();
  return registered && { guest: registered, cookie };
}

export async function prepareSeatLogin(
  db: PasskeyDatabase,
  source: Guest | null,
  key: StoredPasskey,
  newCounter: number,
  seat: Reservation,
  now: number,
): Promise<{ cookie: string; login: SeatLogin } | null> {
  if (
    !seat.confirmed ||
    !Number.isInteger(newCounter) ||
    newCounter < 0 ||
    newCounter > 4_294_967_295 ||
    ((key.counter !== 0 || newCounter !== 0) && newCounter <= key.counter)
  )
    return null;

  const { sessionId, expiresAt, hash, cookie } = await newSession(now);
  const prepared = await db
    .prepare(
      `INSERT INTO seat_logins
         (reservation_id, player_id, room_id, seat, generation, session_id, session_expires_at,
          token_hash, source_session_id, source_player_id, source_generation,
          credential_id, user_handle, public_key, counter, new_counter, expires_at)
       SELECT r.reservation_id, r.player_id, r.room_id, r.seat, p.session_generation, ?, ?, ?,
              ?, ?, ?, k.credential_id, u.user_handle, k.public_key, k.counter, ?, ?
       FROM seat_reservations r JOIN players p ON p.player_id = r.player_id
       JOIN passkeys k ON k.player_id = p.player_id
       JOIN passkey_users u ON u.player_id = p.player_id
       WHERE r.reservation_id = ? AND r.room_id = ? AND r.player_id = ? AND r.seat = ?
         AND r.confirmed = 1 AND k.credential_id = ? AND k.public_key = ? AND k.counter = ?
         AND u.user_handle = ? AND p.player_id = ? AND p.session_generation = ?
         ${source ? `AND ${activeSource}` : ""}
       ON CONFLICT (reservation_id) DO UPDATE SET
         player_id = excluded.player_id, room_id = excluded.room_id, seat = excluded.seat,
         generation = excluded.generation, session_id = excluded.session_id,
         session_expires_at = excluded.session_expires_at, token_hash = excluded.token_hash,
         source_session_id = excluded.source_session_id, source_player_id = excluded.source_player_id,
         source_generation = excluded.source_generation, credential_id = excluded.credential_id,
         user_handle = excluded.user_handle, public_key = excluded.public_key,
         counter = excluded.counter, new_counter = excluded.new_counter, expires_at = excluded.expires_at
       WHERE seat_logins.expires_at <= ?
       RETURNING reservation_id`,
    )
    .bind(
      sessionId,
      expiresAt,
      hash,
      source?.sessionId ?? null,
      source?.playerId ?? null,
      source?.generation ?? null,
      newCounter,
      now + seatLoginLifetime,
      seat.reservationId,
      seat.roomId,
      seat.playerId,
      seat.seat,
      key.id,
      key.publicKey,
      key.counter,
      key.userHandle,
      key.playerId,
      key.generation,
      ...(source ? [source.sessionId, source.playerId, source.generation, now] : []),
      now,
    )
    .first<{ reservation_id: string }>();
  return (
    prepared && {
      cookie,
      login: {
        playerId: seat.playerId,
        roomId: seat.roomId,
        reservationId: seat.reservationId,
        seat: seat.seat,
        generation: key.generation,
        sessionId,
      },
    }
  );
}

export async function commitSeatLogin(
  db: PasskeyDatabase,
  login: SeatLogin,
  now: number,
): Promise<Guest | null> {
  return db
    .prepare(
      `INSERT INTO passkey_sessions
         (action, player_id, nickname, nickname_version, generation, session_id, expires_at,
          token_hash, source_session_id, credential_id, counter)
       SELECT 'login', p.player_id, p.nickname, p.nickname_version, p.session_generation + 1,
              l.session_id, l.session_expires_at, l.token_hash, l.source_session_id,
              k.credential_id, l.new_counter
       FROM seat_logins l
       JOIN seat_reservations r ON r.reservation_id = l.reservation_id
         AND r.player_id = l.player_id AND r.room_id = l.room_id AND r.seat = l.seat
         AND r.confirmed = 1
       JOIN players p ON p.player_id = l.player_id AND p.session_generation = l.generation
       JOIN passkeys k ON k.credential_id = l.credential_id AND k.player_id = l.player_id
         AND k.public_key = l.public_key AND k.counter = l.counter
       JOIN passkey_users u ON u.player_id = l.player_id AND u.user_handle = l.user_handle
       WHERE l.reservation_id = ? AND l.player_id = ? AND l.room_id = ? AND l.seat = ?
         AND l.generation = ? AND l.session_id = ? AND l.expires_at > ? AND l.session_expires_at > ?
         AND (l.source_session_id IS NULL OR EXISTS (
           SELECT 1 FROM sessions s JOIN players source ON source.player_id = s.player_id
           WHERE s.session_id = l.source_session_id AND s.player_id = l.source_player_id
             AND s.generation = l.source_generation AND source.session_generation = s.generation
             AND s.expires_at > ?
             AND NOT EXISTS (SELECT 1 FROM seat_reservations WHERE player_id = s.player_id)
         ))
       ${returningGuest}`,
    )
    .bind(
      login.reservationId,
      login.playerId,
      login.roomId,
      login.seat,
      login.generation,
      login.sessionId,
      now,
      now,
      now,
    )
    .first<Guest>();
}

export async function reconcileSeatLogin(
  db: PasskeyDatabase,
  login: SeatLogin,
): Promise<"committed" | "cancelled"> {
  // 先にこの交代だけを消し、照合後に遅着した確定が通らないようにする。
  await db
    .prepare(
      `DELETE FROM seat_logins WHERE reservation_id = ? AND player_id = ? AND room_id = ?
         AND seat = ? AND generation = ? AND session_id = ? RETURNING reservation_id`,
    )
    .bind(
      login.reservationId,
      login.playerId,
      login.roomId,
      login.seat,
      login.generation,
      login.sessionId,
    )
    .first();

  const current = await db
    .prepare(
      `SELECT p.session_generation AS generation, s.player_id AS sessionPlayerId,
              s.generation AS sessionGeneration
       FROM players p JOIN seat_reservations r ON r.player_id = p.player_id
       LEFT JOIN sessions s ON s.session_id = ?
       WHERE p.player_id = ? AND r.reservation_id = ? AND r.room_id = ? AND r.seat = ?
         AND r.confirmed = 1`,
    )
    .bind(login.sessionId, login.playerId, login.reservationId, login.roomId, login.seat)
    .first<{
      generation: number;
      sessionPlayerId: string | null;
      sessionGeneration: number | null;
    }>();
  if (current?.generation === login.generation && current.sessionPlayerId === null)
    return "cancelled";
  if (
    current?.generation === login.generation + 1 &&
    current.sessionPlayerId === login.playerId &&
    current.sessionGeneration === current.generation
  )
    return "committed";
  throw new Error("Unable to reconcile seat login");
}

export async function activeSeatSession(
  db: PasskeyDatabase,
  access: {
    sessionId: string;
    sessionGeneration: number;
    playerId: string;
    reservationId: string;
    seat: "A" | "B";
  },
  now: number,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 FROM sessions s JOIN players p ON p.player_id = s.player_id
       JOIN seat_reservations r ON r.player_id = p.player_id
       WHERE s.session_id = ? AND s.generation = ? AND s.player_id = ? AND s.expires_at > ?
         AND p.session_generation = s.generation AND r.reservation_id = ? AND r.seat = ?
         AND r.confirmed = 1`,
    )
    .bind(
      access.sessionId,
      access.sessionGeneration,
      access.playerId,
      now,
      access.reservationId,
      access.seat,
    )
    .first();
  return row !== null;
}

export async function loginWithPasskey(
  db: PasskeyDatabase,
  source: Guest | null,
  key: StoredPasskey,
  newCounter: number,
  now: number,
): Promise<{ guest: Guest; cookie: string } | null> {
  if ((key.counter !== 0 || newCounter !== 0) && newCounter <= key.counter) return null;
  const { sessionId, expiresAt, hash, cookie } = await newSession(now);
  const guest = await db
    .prepare(
      `INSERT INTO passkey_sessions
         (action, player_id, nickname, nickname_version, generation, session_id, expires_at,
          token_hash, source_session_id, credential_id, counter)
       SELECT 'login', p.player_id, p.nickname, p.nickname_version, p.session_generation + 1,
              ?, ?, ?, ?, k.credential_id, ?
       FROM passkeys k JOIN passkey_users u ON u.player_id = k.player_id
       JOIN players p ON p.player_id = k.player_id
       WHERE k.credential_id = ? AND k.public_key = ? AND k.counter = ? AND u.user_handle = ?
         AND p.player_id = ? AND p.session_generation = ?
         AND NOT EXISTS (SELECT 1 FROM seat_reservations WHERE player_id = p.player_id)
         ${source ? `AND ${activeSource}` : ""}
       ${returningGuest}`,
    )
    .bind(
      sessionId,
      expiresAt,
      hash,
      source?.sessionId ?? null,
      newCounter,
      key.id,
      key.publicKey,
      key.counter,
      key.userHandle,
      key.playerId,
      key.generation,
      ...(source ? [source.sessionId, source.playerId, source.generation, now] : []),
    )
    .first<Guest>();
  return guest && { guest, cookie };
}
