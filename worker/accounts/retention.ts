export const noticeLifetimeMs = 30 * 60_000;

interface RetentionDatabase<Statement> {
  prepare(sql: string): { bind(cutoff: number): Statement };
  batch(statements: Statement[]): Promise<unknown>;
}

interface GuestRetentionDatabase {
  prepare(sql: string): {
    bind(lastDay: number, now: number): { run(): Promise<unknown> };
  };
}

export async function purgeInactiveGuests(db: GuestRetentionDatabase, now: number): Promise<void> {
  // 利用日の終わりから満30日。保護対象を除いてから件数を制限し、同じ文で削除する。
  const lastDay = Math.floor(now / 86_400_000) - 1 - 30;
  await db
    .prepare(
      `DELETE FROM players WHERE rowid IN (
         SELECT p.rowid FROM players p WHERE p.guest_last_day <= ?
           AND NOT EXISTS (SELECT 1 FROM passkey_users WHERE player_id = p.player_id)
           AND NOT EXISTS (SELECT 1 FROM pending_deletions WHERE player_id = p.player_id)
           AND NOT EXISTS (SELECT 1 FROM seat_reservations WHERE player_id = p.player_id)
           AND NOT EXISTS (SELECT 1 FROM sessions WHERE player_id = p.player_id AND expires_at > ?)
           AND NOT EXISTS (SELECT 1 FROM seat_logins WHERE source_player_id = p.player_id)
         ORDER BY p.guest_last_day, p.rowid LIMIT 32
       )`,
    )
    .bind(lastDay, now)
    .run();
}

export async function purgeExpired<Statement>(
  db: RetentionDatabase<Statement>,
  now: number,
): Promise<void> {
  // 予約中の人を先に除き、古い通知だけで毎回の上限を使い切らないようにする。
  const notices = ["finished_notices", "invalid_notices"].map((table) =>
    db
      .prepare(`DELETE FROM ${table} WHERE rowid IN (
        SELECT rowid FROM ${table} WHERE ended_at <= ?
          AND NOT EXISTS (SELECT 1 FROM seat_reservations WHERE player_id = ${table}.player_id)
        ORDER BY ended_at LIMIT 32
      )`)
      .bind(now - noticeLifetimeMs),
  );
  const expiring = [
    "passkey_challenges",
    "key_change_challenges",
    "deletion_challenges",
    "seat_logins",
    "rematch_offers",
  ].map((table) =>
    db
      .prepare(`DELETE FROM ${table} WHERE rowid IN (
        SELECT rowid FROM ${table} WHERE expires_at <= ? ORDER BY expires_at LIMIT 32
      )`)
      // 期限直前に受け付けて容量照会中の同意を消さない。新規の受付期限は延ばさない。
      .bind(table === "rematch_offers" ? now - 60_000 : now),
  );
  await db.batch([...notices, ...expiring]);
}
