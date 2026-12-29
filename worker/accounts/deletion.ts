import { challengeLifetime } from "./challenges.ts";
import type { Guest } from "./guests.ts";
import type { StoredPasskey } from "./passkeys.ts";

interface DeletionDatabase {
  prepare(sql: string): {
    bind(...values: (string | number | Uint8Array | null)[]): { first<T>(): Promise<T | null> };
  };
}

export type DeletionProof = { key: StoredPasskey; newCounter: number; challenge: string } | null;

const activeSession = `s.session_id = ? AND s.player_id = ? AND s.generation = ?
  AND p.session_generation = s.generation AND s.expires_at > ?
  AND NOT EXISTS (SELECT 1 FROM seat_reservations WHERE player_id = p.player_id)`;

function active(guest: Guest, now: number) {
  return [guest.sessionId, guest.playerId, guest.generation, now] as const;
}

function validCounter(counter: number) {
  return Number.isInteger(counter) && counter >= 0 && counter <= 4_294_967_295;
}

export async function issueDeletionChallenge(
  db: DeletionDatabase,
  guest: Guest,
  challenge: string,
  now: number,
): Promise<boolean> {
  if (!challenge) return false;
  const row = await db
    .prepare(
      `INSERT INTO deletion_challenges
         (binding, player_id, generation, challenge, issued_at, expires_at)
       SELECT s.session_id, p.player_id, p.session_generation, ?, ?, ?
       FROM sessions s JOIN players p ON p.player_id = s.player_id
       WHERE ${activeSession}
         AND EXISTS (SELECT 1 FROM passkey_users u JOIN passkeys k ON k.player_id = u.player_id
                     WHERE u.player_id = p.player_id)
       ON CONFLICT (binding) DO UPDATE SET
         player_id = excluded.player_id, generation = excluded.generation,
         challenge = excluded.challenge, issued_at = excluded.issued_at,
         expires_at = excluded.expires_at, consumed = 0
       WHERE excluded.issued_at >= deletion_challenges.issued_at + 3000
         AND excluded.challenge <> deletion_challenges.challenge
       RETURNING binding`,
    )
    .bind(challenge, now, now + challengeLifetime, ...active(guest, now))
    .first();
  return row !== null;
}

export async function consumeDeletionChallenge(
  db: DeletionDatabase,
  guest: Guest,
  challenge: string,
  now: number,
): Promise<boolean> {
  if (!challenge) return false;
  const row = await db
    .prepare(
      `UPDATE deletion_challenges SET consumed = 1
       WHERE binding = ? AND player_id = ? AND generation = ? AND challenge = ?
         AND consumed = 0 AND issued_at <= ? AND expires_at > ?
         AND EXISTS (SELECT 1 FROM sessions s JOIN players p ON p.player_id = s.player_id
                     WHERE ${activeSession}
                       AND EXISTS (SELECT 1 FROM passkey_users u
                                   JOIN passkeys k ON k.player_id = u.player_id
                                   WHERE u.player_id = p.player_id))
       RETURNING binding`,
    )
    .bind(
      guest.sessionId,
      guest.playerId,
      guest.generation,
      challenge,
      now,
      now,
      ...active(guest, now),
    )
    .first();
  return row !== null;
}

// 呼び出し元はこの要求でチャレンジを消費し、本人鍵の署名を検証した場合だけ proof を渡す。
export async function deleteAccount(
  db: DeletionDatabase,
  guest: Guest,
  proof: DeletionProof,
  now: number,
): Promise<boolean> {
  if (
    proof &&
    (!proof.challenge ||
      !validCounter(proof.key.counter) ||
      !validCounter(proof.newCounter) ||
      ((proof.key.counter !== 0 || proof.newCounter !== 0) &&
        proof.newCounter <= proof.key.counter))
  )
    return false;

  const registered = `EXISTS (
    SELECT 1 FROM passkeys k JOIN passkey_users u ON u.player_id = k.player_id
    JOIN deletion_challenges c ON c.player_id = k.player_id
    WHERE k.player_id = players.player_id AND k.credential_id = ? AND k.public_key = ?
      AND k.counter = ? AND u.user_handle = ? AND players.player_id = ?
      AND players.session_generation = ? AND c.binding = ? AND c.generation = players.session_generation
      AND c.challenge = ? AND c.consumed = 1 AND c.issued_at <= ? AND c.expires_at > ?
      AND ((k.counter = 0 AND ? = 0) OR ? > k.counter)
  )`;
  // 退会用の表と戦績削除トリガーは同じ移行で作る。移行前のDBではゲストも削除しない。
  const unregistered = `NOT EXISTS (SELECT 1 FROM passkey_users WHERE player_id = players.player_id)
    AND NOT EXISTS (SELECT 1 FROM passkeys WHERE player_id = players.player_id)
    AND NOT EXISTS (SELECT 1 FROM deletion_challenges WHERE binding = ?)`;

  const row = await db
    .prepare(
      `DELETE FROM players
       WHERE player_id = ? AND session_generation = ?
         AND EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = ?
                     AND s.player_id = players.player_id AND s.generation = players.session_generation
                     AND s.expires_at > ?)
         AND NOT EXISTS (SELECT 1 FROM seat_reservations WHERE player_id = players.player_id)
         AND ${proof ? registered : unregistered}
       RETURNING player_id`,
    )
    .bind(
      guest.playerId,
      guest.generation,
      guest.sessionId,
      now,
      ...(proof
        ? [
            proof.key.id,
            proof.key.publicKey,
            proof.key.counter,
            proof.key.userHandle,
            proof.key.playerId,
            proof.key.generation,
            guest.sessionId,
            proof.challenge,
            now,
            now,
            proof.newCounter,
            proof.newCounter,
          ]
        : [guest.sessionId]),
    )
    .first();
  return row !== null;
}
