import { newSession, type Guest } from "./guests.ts";
import type { NewPasskey, StoredPasskey } from "./passkeys.ts";

export type KeyChange = { type: "add" } | { type: "remove"; slot: number };

interface KeyManagementDatabase {
  prepare(sql: string): {
    bind(...values: (string | number | Uint8Array | null)[]): {
      first<T>(): Promise<T | null>;
      all<T>(): Promise<{ results: T[] }>;
    };
  };
}

const activeSession = `s.session_id = ? AND s.player_id = ? AND s.generation = ?
  AND p.session_generation = s.generation AND s.expires_at > ?
  AND NOT EXISTS (SELECT 1 FROM seat_reservations WHERE player_id = p.player_id)`;

const returningGuest = `RETURNING player_id AS playerId, nickname, nickname_version AS nicknameVersion,
  session_id AS sessionId, generation, expires_at AS expiresAt`;

function active(guest: Guest, now: number) {
  return [guest.sessionId, guest.playerId, guest.generation, now] as const;
}

function validChange(change: KeyChange) {
  return (
    change.type === "add" ||
    (change.type === "remove" && Number.isSafeInteger(change.slot) && change.slot > 0)
  );
}

function slot(change: KeyChange) {
  return change.type === "remove" ? change.slot : null;
}

function validCounter(counter: number) {
  return Number.isInteger(counter) && counter >= 0 && counter <= 4_294_967_295;
}

export async function listKeys(
  db: KeyManagementDatabase,
  guest: Guest,
  now: number,
): Promise<{ slot: number; id: string; userHandle: string }[] | null> {
  const rows = await db
    .prepare(
      `SELECT slots.slot, k.credential_id AS id, u.user_handle AS userHandle
       FROM sessions s JOIN players p ON p.player_id = s.player_id
       LEFT JOIN passkey_users u ON u.player_id = p.player_id
       LEFT JOIN passkeys k ON k.player_id = p.player_id
       LEFT JOIN passkey_slots slots ON slots.credential_id = k.credential_id
       WHERE ${activeSession}
       ORDER BY slots.slot`,
    )
    .bind(...active(guest, now))
    .all<{ slot: number; id: string; userHandle: string } | { id: null }>();
  if (!rows.results.length) return null;
  return rows.results.filter(
    (row): row is { slot: number; id: string; userHandle: string } => row.id !== null,
  );
}

export async function issueKeyChallenge(
  db: KeyManagementDatabase,
  guest: Guest,
  change: KeyChange,
  challenge: string,
  now: number,
): Promise<boolean> {
  if (!validChange(change) || !challenge) return false;
  const row = await db
    .prepare(
      `INSERT INTO key_change_challenges
         (binding, player_id, generation, purpose, target_slot, challenge, issued_at, expires_at)
       SELECT s.session_id, p.player_id, p.session_generation, ?, ?, ?, ?, ?
       FROM sessions s JOIN players p ON p.player_id = s.player_id
       WHERE ${activeSession}
         AND EXISTS (SELECT 1 FROM passkey_users WHERE player_id = p.player_id)
         AND ((? = 'add' AND (SELECT count(*) FROM passkeys WHERE player_id = p.player_id) BETWEEN 1 AND 7)
           OR (? = 'remove' AND (SELECT count(*) FROM passkeys WHERE player_id = p.player_id) > 1
             AND EXISTS (SELECT 1 FROM passkey_slots WHERE player_id = p.player_id AND slot = ?)))
       ON CONFLICT (binding) DO UPDATE SET
         player_id = excluded.player_id, generation = excluded.generation,
         purpose = excluded.purpose, target_slot = excluded.target_slot,
         challenge = excluded.challenge, issued_at = excluded.issued_at,
         expires_at = excluded.expires_at, consumed = 0
       WHERE excluded.issued_at >= key_change_challenges.issued_at + 3000
       RETURNING binding`,
    )
    .bind(
      change.type,
      slot(change),
      challenge,
      now,
      now + 120_000,
      ...active(guest, now),
      change.type,
      change.type,
      slot(change),
    )
    .first();
  return row !== null;
}

export async function consumeKeyChallenge(
  db: KeyManagementDatabase,
  guest: Guest,
  change: KeyChange,
  challenge: string,
  now: number,
): Promise<boolean> {
  if (!validChange(change) || !challenge) return false;
  const row = await db
    .prepare(
      `UPDATE key_change_challenges SET consumed = 1
       WHERE binding = ? AND player_id = ? AND generation = ? AND purpose = ?
         AND target_slot IS ? AND challenge = ? AND consumed = 0 AND expires_at > ?
         AND EXISTS (SELECT 1 FROM sessions s JOIN players p ON p.player_id = s.player_id
                     WHERE ${activeSession})
       RETURNING binding`,
    )
    .bind(
      guest.sessionId,
      guest.playerId,
      guest.generation,
      change.type,
      slot(change),
      challenge,
      now,
      ...active(guest, now),
    )
    .first();
  return row !== null;
}

export async function reauthenticateKey(
  db: KeyManagementDatabase,
  guest: Guest,
  key: StoredPasskey,
  newCounter: number,
  change: KeyChange & { challenge: string },
  registrationChallenge: string | null,
  now: number,
): Promise<{ guest: Guest; cookie: string } | null> {
  if (
    !validChange(change) ||
    !validCounter(newCounter) ||
    !validCounter(key.counter) ||
    ((key.counter !== 0 || newCounter !== 0) && newCounter <= key.counter) ||
    (change.type === "add" ? !registrationChallenge : registrationChallenge !== null)
  )
    return null;

  const { sessionId, expiresAt, hash, cookie } = await newSession(now);
  const updated = await db
    .prepare(
      `INSERT INTO key_management_sessions
         (action, player_id, nickname, nickname_version, generation, session_id, expires_at,
          token_hash, source_session_id, credential_id, counter, target_slot, challenge, issued_at)
       SELECT ?, p.player_id, p.nickname, p.nickname_version, p.session_generation + 1,
              ?, ?, ?, s.session_id, k.credential_id, ?, ?, ?, ?
       FROM sessions s JOIN players p ON p.player_id = s.player_id
       JOIN passkeys k ON k.player_id = p.player_id
       JOIN passkey_users u ON u.player_id = p.player_id
       JOIN key_change_challenges c ON c.binding = s.session_id AND c.player_id = p.player_id
         AND c.generation = p.session_generation
       WHERE ${activeSession} AND p.player_id = ? AND p.session_generation = ?
         AND k.credential_id = ? AND k.public_key = ? AND k.counter = ? AND u.user_handle = ?
         AND c.purpose = ? AND c.target_slot IS ? AND c.challenge = ? AND c.consumed = 1 AND c.expires_at > ?
         AND ((? = 'add' AND (SELECT count(*) FROM passkeys WHERE player_id = p.player_id) BETWEEN 1 AND 7
               AND c.challenge <> ?)
           OR (? = 'remove' AND (SELECT count(*) FROM passkeys WHERE player_id = p.player_id) > 1
               AND EXISTS (SELECT 1 FROM passkey_slots WHERE player_id = p.player_id
                           AND slot = ? AND credential_id <> k.credential_id)))
       ${returningGuest}`,
    )
    .bind(
      change.type === "add" ? "reauth_add" : "remove",
      sessionId,
      expiresAt,
      hash,
      newCounter,
      slot(change),
      registrationChallenge,
      now,
      ...active(guest, now),
      key.playerId,
      key.generation,
      key.id,
      key.publicKey,
      key.counter,
      key.userHandle,
      change.type,
      slot(change),
      change.challenge,
      now,
      change.type,
      registrationChallenge,
      change.type,
      slot(change),
    )
    .first<Guest>();
  return updated && { guest: updated, cookie };
}

export async function consumeAddition(
  db: KeyManagementDatabase,
  guest: Guest,
  challenge: string,
  now: number,
): Promise<boolean> {
  if (!challenge) return false;
  const row = await db
    .prepare(
      `UPDATE key_change_challenges SET consumed = 1
       WHERE binding = ? AND player_id = ? AND generation = ? AND purpose = 'registration'
         AND challenge = ? AND consumed = 0 AND expires_at > ?
         AND EXISTS (SELECT 1 FROM sessions s JOIN players p ON p.player_id = s.player_id
                     WHERE ${activeSession})
       RETURNING binding`,
    )
    .bind(guest.sessionId, guest.playerId, guest.generation, challenge, now, ...active(guest, now))
    .first();
  return row !== null;
}

export async function addKey(
  db: KeyManagementDatabase,
  guest: Guest,
  key: NewPasskey,
  now: number,
): Promise<{ guest: Guest; cookie: string } | null> {
  if (!key.id || !validCounter(key.counter)) return null;
  const { sessionId, expiresAt, hash, cookie } = await newSession(now);
  const updated = await db
    .prepare(
      `INSERT INTO key_management_sessions
         (action, player_id, nickname, nickname_version, generation, session_id, expires_at,
          token_hash, source_session_id, credential_id, public_key, counter, issued_at)
       SELECT 'add', p.player_id, p.nickname, p.nickname_version, p.session_generation + 1,
              ?, ?, ?, s.session_id, ?, ?, ?, ?
       FROM sessions s JOIN players p ON p.player_id = s.player_id
       JOIN passkey_users u ON u.player_id = p.player_id
       JOIN key_change_challenges c ON c.binding = s.session_id AND c.player_id = p.player_id
         AND c.generation = p.session_generation
       WHERE ${activeSession} AND u.user_handle = ?
         AND c.purpose = 'registration' AND c.consumed = 1 AND c.expires_at > ?
         AND (SELECT count(*) FROM passkeys WHERE player_id = p.player_id) BETWEEN 1 AND 7
         AND NOT EXISTS (SELECT 1 FROM passkeys WHERE credential_id = ?)
       ${returningGuest}`,
    )
    .bind(
      sessionId,
      expiresAt,
      hash,
      key.id,
      key.publicKey,
      key.counter,
      now,
      ...active(guest, now),
      key.userHandle,
      now,
      key.id,
    )
    .first<Guest>();
  return updated && { guest: updated, cookie };
}
