import { noticeLifetimeMs } from "./retention.ts";

interface Database {
  prepare(sql: string): {
    bind(...values: (string | number | null)[]): {
      run(): Promise<unknown>;
      first<T>(): Promise<T | null>;
    };
  };
}

type InvalidReason = "bothMissing" | "serviceFailure";

export async function releaseInvalid(
  db: Database,
  roomId: string,
  reservations: readonly [string, string],
  at: number,
  reason: InvalidReason = "bothMissing",
) {
  // 旧予約の再試行で次の席を解放したり、より新しい終了通知を上書きしたりしない。
  await db
    .prepare(`INSERT OR REPLACE INTO invalid_notices (player_id, room_id, ended_at, reason)
      SELECT player_id, room_id, ?, ? FROM seat_reservations
      WHERE room_id = ? AND reservation_id IN (?, ?)`)
    .bind(at, reason, roomId, ...reservations)
    .run();
}

export async function invalidNotice(
  db: Database,
  playerId: string,
  roomId: string | null,
  now: number,
) {
  const notice = await db
    .prepare(`SELECT ended_at AS at, reason FROM invalid_notices
      WHERE player_id = ? AND (? IS NULL OR room_id = ?) AND ended_at > ? AND ended_at <= ?`)
    .bind(playerId, roomId, roomId, now - noticeLifetimeMs, now)
    .first<{ at: number; reason: InvalidReason }>();
  return notice && ({ kind: "invalid", reason: notice.reason, at: notice.at } as const);
}
