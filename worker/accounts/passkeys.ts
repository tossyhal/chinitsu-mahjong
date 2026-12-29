import { newSession, type Guest } from "./guests.ts";

export type NewPasskey = {
  id: string;
  publicKey: Uint8Array;
  counter: number;
  userHandle: string;
};

export type StoredPasskey = NewPasskey & { playerId: string; generation: number };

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
