import type { Guest } from "./guests.ts";

interface ChallengeDatabase {
  prepare(sql: string): {
    bind(...values: (string | number | null)[]): { first<T>(): Promise<T | null> };
  };
}

export type ChallengeOwner = Guest | { anonymous: string };
export const challengeLifetime = 120_000;

function binding(owner: ChallengeOwner) {
  return "anonymous" in owner
    ? ([`anonymous:${owner.anonymous}`, null, null] as const)
    : ([owner.sessionId, owner.playerId, owner.generation] as const);
}

export async function issueChallenge(
  db: ChallengeDatabase,
  owner: ChallengeOwner,
  options: { challenge: string; user?: { id: string } },
  now: number,
): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO passkey_challenges
       (binding, player_id, generation, purpose, challenge, user_handle, issued_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (binding) DO UPDATE SET
       player_id = excluded.player_id, generation = excluded.generation,
       purpose = excluded.purpose, challenge = excluded.challenge, user_handle = excluded.user_handle,
       issued_at = excluded.issued_at, expires_at = excluded.expires_at, consumed = 0
     WHERE excluded.issued_at >= issued_at + 3000
     RETURNING issued_at`,
    )
    .bind(
      ...binding(owner),
      options.user ? "register" : "login",
      options.challenge,
      options.user?.id ?? null,
      now,
      now + challengeLifetime,
    )
    .first();
  return row !== null;
}

export async function consumeChallenge(
  db: ChallengeDatabase,
  owner: ChallengeOwner,
  purpose: "register" | "login",
  challenge: string,
  now: number,
): Promise<{ userHandle: string | null } | null> {
  return db
    .prepare(
      `UPDATE passkey_challenges SET consumed = 1
     WHERE binding = ? AND player_id IS ? AND generation IS ? AND purpose = ?
       AND challenge = ? AND consumed = 0 AND expires_at > ?
     RETURNING user_handle AS userHandle`,
    )
    .bind(...binding(owner), purpose, challenge, now)
    .first<{ userHandle: string | null }>();
}
