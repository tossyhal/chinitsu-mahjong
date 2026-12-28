import type { Reservation } from "./seats.ts";

interface RecoveryDatabase<Statement> {
  prepare(sql: string): Statement;
  batch<T = unknown>(statements: Statement[]): Promise<{ results: T[] }[]>;
}

export type RecoveryReservation = Pick<Reservation, "roomId" | "playerId" | "reservationId">;

// rowid は一巡するための位置だけに使う。再利用や再編成があっても卓では必ず予約IDを照合する。
const page = `FROM seat_reservations
  WHERE rowid > (SELECT last_row FROM recovery_cursor WHERE id = 1)
    AND rowid <= (SELECT upper_row FROM recovery_cursor WHERE id = 1)
  ORDER BY rowid LIMIT 8`;

export async function nextRecoveryBatch<Statement>(
  db: RecoveryDatabase<Statement>,
): Promise<RecoveryReservation[]> {
  // 追加が続いても先頭へ戻れるように一巡の上限を固定する。個々の卓の失敗では巻き戻さない。
  const [, selected] = await db.batch<RecoveryReservation>([
    db.prepare(`UPDATE recovery_cursor
      SET last_row = 0, upper_row = (SELECT max(rowid) FROM seat_reservations)
      WHERE id = 1 AND EXISTS (SELECT 1 FROM seat_reservations)
        AND NOT EXISTS (SELECT 1 FROM seat_reservations WHERE rowid > last_row AND rowid <= upper_row)`),
    db.prepare(
      `SELECT room_id AS roomId, player_id AS playerId, reservation_id AS reservationId ${page}`,
    ),
    db.prepare(`UPDATE recovery_cursor SET last_row = (SELECT max(position) FROM (
      SELECT rowid AS position ${page}
    )) WHERE id = 1 AND EXISTS (SELECT 1 FROM seat_reservations)`),
  ]);
  return selected.results;
}
