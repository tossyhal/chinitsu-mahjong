interface ReceiptDatabase {
  prepare(sql: string): {
    bind(...values: (string | number | Uint8Array | null)[]): {
      first<T>(): Promise<T | null>;
    };
  };
}

type Key = {
  playerId: string;
  reservationId: string;
  roomId: string;
  seat: "A" | "B";
  matchId: string;
  generation: number;
};

type Receipt = {
  matchId: string;
  generation: number;
  disconnectedAt: number | null;
  receivedAt: number | null;
};

function integer(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

function checkKey(input: Key) {
  if (
    !input.playerId ||
    !input.reservationId ||
    !input.roomId ||
    !input.matchId ||
    (input.seat !== "A" && input.seat !== "B") ||
    !integer(input.generation)
  )
    throw Error("Invalid receipt key");
}

export async function admitResume(
  db: ReceiptDatabase,
  input: Key & {
    sessionId: string;
    sessionGeneration: number;
    disconnectedAt: number | null;
    receivedAt: number;
  },
): Promise<boolean> {
  checkKey(input);
  if (
    !input.sessionId ||
    !integer(input.sessionGeneration) ||
    !integer(input.receivedAt) ||
    (input.disconnectedAt !== null &&
      (!integer(input.disconnectedAt) || input.disconnectedAt > input.receivedAt))
  )
    throw Error("Invalid resume receipt");
  const row = await db
    .prepare(
      `INSERT INTO resume_receipts
         (reservation_id, match_id, generation, disconnected_at, received_at)
       SELECT r.reservation_id, ?5, ?6, ?7, ?8
       FROM sessions s JOIN players p ON p.player_id = s.player_id
       JOIN seat_reservations r ON r.player_id = p.player_id
       JOIN beta_release b ON b.id = 1 JOIN beta_receipt_release v ON v.id = b.id
       WHERE s.session_id = ?9 AND s.generation = ?10 AND s.player_id = ?1
         AND s.expires_at > ?8 AND p.session_generation = s.generation
         AND r.reservation_id = ?2 AND r.room_id = ?3 AND r.seat = ?4 AND r.confirmed = 1
       ON CONFLICT (reservation_id) DO UPDATE SET
         generation = excluded.generation,
         disconnected_at = CASE WHEN excluded.generation > resume_receipts.generation
           THEN excluded.disconnected_at ELSE resume_receipts.disconnected_at END,
         received_at = CASE WHEN excluded.generation > resume_receipts.generation
           THEN excluded.received_at
           WHEN excluded.disconnected_at IS NULL AND resume_receipts.disconnected_at IS NULL
             THEN min(excluded.received_at, resume_receipts.received_at)
           ELSE resume_receipts.received_at END
       WHERE resume_receipts.match_id = excluded.match_id AND (
         excluded.generation > resume_receipts.generation OR (
           excluded.generation = resume_receipts.generation
           AND resume_receipts.received_at IS NOT NULL AND (
             resume_receipts.disconnected_at IS excluded.disconnected_at
             OR (resume_receipts.disconnected_at IS NULL
                 AND excluded.disconnected_at >= resume_receipts.received_at)
             OR (excluded.disconnected_at IS NULL
                 AND resume_receipts.disconnected_at <= excluded.received_at)
           )
         )
       )
       RETURNING reservation_id AS reservationId`,
    )
    .bind(
      input.playerId,
      input.reservationId,
      input.roomId,
      input.seat,
      input.matchId,
      input.generation,
      input.disconnectedAt,
      input.receivedAt,
      input.sessionId,
      input.sessionGeneration,
    )
    .first<{ reservationId: string }>();
  if (row === null) return false;
  if (row.reservationId !== input.reservationId) throw Error("Invalid resume admission result");
  return true;
}

export async function resolveDisconnect(
  db: ReceiptDatabase,
  input: Key & { disconnectedAt: number; at: number },
): Promise<"clear" | "protected"> {
  checkKey(input);
  if (!integer(input.disconnectedAt) || !integer(input.at) || input.disconnectedAt > input.at)
    throw Error("Invalid disconnect decision");
  const row = await db
    .prepare(
      `INSERT INTO resume_receipts
         (reservation_id, match_id, generation, disconnected_at, received_at)
       SELECT r.reservation_id, ?5, ?6, ?7, NULL
       FROM seat_reservations r
       JOIN beta_release b ON b.id = 1 JOIN beta_receipt_release v ON v.id = b.id
       WHERE r.player_id = ?1 AND r.reservation_id = ?2 AND r.room_id = ?3
         AND r.seat = ?4 AND r.confirmed = 1
       ON CONFLICT (reservation_id) DO UPDATE SET
         generation = CASE WHEN excluded.generation > resume_receipts.generation
           THEN excluded.generation ELSE resume_receipts.generation END,
         disconnected_at = CASE WHEN excluded.generation > resume_receipts.generation
           THEN excluded.disconnected_at ELSE resume_receipts.disconnected_at END,
         received_at = CASE WHEN excluded.generation > resume_receipts.generation
           THEN NULL ELSE resume_receipts.received_at END
       WHERE resume_receipts.match_id = excluded.match_id
       RETURNING match_id AS matchId, generation, disconnected_at AS disconnectedAt,
                 received_at AS receivedAt`,
    )
    .bind(
      input.playerId,
      input.reservationId,
      input.roomId,
      input.seat,
      input.matchId,
      input.generation,
      input.disconnectedAt,
    )
    .first<Receipt>();
  if (
    row === null ||
    row.matchId !== input.matchId ||
    !integer(row.generation) ||
    (row.disconnectedAt !== null && !integer(row.disconnectedAt)) ||
    (row.receivedAt !== null && !integer(row.receivedAt)) ||
    (row.receivedAt === null && row.disconnectedAt === null) ||
    (row.disconnectedAt !== null && row.receivedAt !== null && row.disconnectedAt > row.receivedAt)
  )
    throw Error("Unable to resolve disconnect receipt");
  const protects =
    row.generation === input.generation &&
    row.receivedAt !== null &&
    (row.disconnectedAt === input.disconnectedAt ||
      (row.disconnectedAt === null && row.receivedAt <= input.disconnectedAt));
  if (protects && row.receivedAt! > input.at) throw Error("Invalid receipt chronology");
  return protects ? "protected" : "clear";
}
