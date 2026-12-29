export type Guest = {
  playerId: string;
  nickname: string;
  nicknameVersion: number;
  sessionId: string;
  generation: number;
  expiresAt: number;
};

interface GuestDatabase {
  prepare(sql: string): {
    bind(...values: (string | number | Uint8Array)[]): {
      run(): Promise<unknown>;
      first<T>(): Promise<T | null>;
    };
  };
}

const cookieName = "__Host-guest";
const guestGeneration = 1;
const maxAge = 30 * 24 * 60 * 60;
const graphemes = new Intl.Segmenter("ja", { granularity: "grapheme" });

function validNickname(name: unknown): name is string {
  if (typeof name !== "string") return false;
  if (!/[^\p{White_Space}\p{Default_Ignorable_Code_Point}\p{Mark}]/u.test(name)) return false;
  // 絵文字や文字の連結に使う ZWJ・ZWNJ は書式制御文字から除く。
  if (/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]|(?!\p{Join_Control})\p{Cf}/u.test(name)) return false;
  let count = 0;
  for (const _ of graphemes.segment(name)) {
    if (++count > 12) return false;
  }
  return true;
}

async function tokenHash(token: string) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
}

export async function newSession(now: number) {
  const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return {
    sessionId: crypto.randomUUID(),
    expiresAt: now + maxAge * 1000,
    hash: await tokenHash(token),
    cookie: `${cookieName}=${token}; Max-Age=${maxAge}; Path=/; Secure; HttpOnly; SameSite=Strict`,
  };
}

export async function createGuest(
  db: GuestDatabase,
  nickname: unknown,
  now: number,
): Promise<{ guest: Guest; cookie: string } | null> {
  if (!validNickname(nickname)) return null;

  const { sessionId, expiresAt, hash, cookie } = await newSession(now);
  const guest = {
    playerId: crypto.randomUUID(),
    nickname,
    nicknameVersion: 0,
    sessionId,
    generation: guestGeneration,
    expiresAt,
  };
  await db
    .prepare(
      `INSERT INTO new_guests (player_id, nickname, session_id, generation, expires_at, token_hash)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(guest.playerId, guest.nickname, sessionId, guest.generation, expiresAt, hash)
    .run();
  return { guest, cookie };
}

export async function renameGuest(
  db: GuestDatabase,
  guest: Guest,
  nickname: unknown,
  now: number,
): Promise<"renamed" | "invalid" | "conflict"> {
  if (!validNickname(nickname)) return "invalid";

  const updated = await db
    .prepare(
      `UPDATE players SET nickname = ?, nickname_version = ?
       WHERE player_id = ? AND nickname = ? AND nickname_version = ? AND session_generation = ?
         AND EXISTS (
           SELECT 1 FROM sessions s
           WHERE s.session_id = ? AND s.player_id = players.player_id
             AND s.generation = players.session_generation AND s.expires_at > ?
         )
         AND NOT EXISTS (SELECT 1 FROM seat_reservations WHERE player_id = players.player_id)
       RETURNING player_id`,
    )
    .bind(
      nickname,
      now,
      guest.playerId,
      guest.nickname,
      guest.nicknameVersion,
      guest.generation,
      guest.sessionId,
      now,
    )
    .first();
  return updated ? "renamed" : "conflict";
}

function sessionToken(cookie: string | null): string | null {
  if (!cookie) return null;
  let token: string | null = null;
  for (const pair of cookie.split(";")) {
    const [key, value, extra] = pair.trim().split("=", 3);
    if (key.trim() !== cookieName) continue;
    if (key !== cookieName || token !== null) return null;
    if (extra !== undefined || !/^[a-f0-9]{64}$/.test(value)) return null;
    token = value;
  }
  return token;
}

export async function authenticateGuest(
  db: GuestDatabase,
  cookie: string | null,
  now: number,
): Promise<Guest | null> {
  const token = sessionToken(cookie);
  if (token === null) return null;
  // 公開β専用の列がないDBでも同じ照会を使い、認証結果には必要な列だけを渡す。
  const row = await db
    .prepare(
      `SELECT p.*, s.session_id, s.generation, s.expires_at
       FROM sessions s JOIN players p ON p.player_id = s.player_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND s.generation = p.session_generation`,
    )
    .bind(await tokenHash(token), now)
    .first<{
      player_id: string;
      nickname: string;
      nickname_version: number;
      session_id: string;
      generation: number;
      expires_at: number;
      guest_last_day?: number | null;
    }>();
  if (!row) return null;
  const day = Math.floor(now / 86_400_000);
  // 登録時に世代が進む。利用日がNULLの旧ゲストと登録者を区別し、更新時にも登録を照合する。
  const lastDay = row.guest_last_day;
  if (
    lastDay === null ? row.generation === guestGeneration : lastDay !== undefined && lastDay < day
  ) {
    await db
      .prepare(
        `UPDATE players SET guest_last_day = ?
         WHERE player_id = ? AND (guest_last_day IS NULL OR guest_last_day < ?)
           AND NOT EXISTS (SELECT 1 FROM passkey_users WHERE player_id = players.player_id)
           AND EXISTS (SELECT 1 FROM sessions WHERE session_id = ? AND player_id = players.player_id
                       AND generation = players.session_generation AND expires_at > ?)`,
      )
      .bind(day, row.player_id, day, row.session_id, now)
      .run();
  }
  return {
    playerId: row.player_id,
    nickname: row.nickname,
    nicknameVersion: row.nickname_version,
    sessionId: row.session_id,
    generation: row.generation,
    expiresAt: row.expires_at,
  };
}
