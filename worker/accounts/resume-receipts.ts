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

type Peer = { generation: number; disconnectedAt: number };
type PeerKey = Peer & { reservationId: string };
type BothMissing = PeerKey;

function validCrossing(disconnectedAt: number, receivedAt: number, peer: Peer) {
  return (
    integer(disconnectedAt) &&
    integer(receivedAt) &&
    integer(peer.generation) &&
    integer(peer.disconnectedAt) &&
    receivedAt >= Math.max(disconnectedAt, peer.disconnectedAt) &&
    receivedAt - Math.max(disconnectedAt, peer.disconnectedAt) < 10_000 &&
    receivedAt - peer.disconnectedAt >= 60_000 &&
    disconnectedAt - peer.disconnectedAt < 60_000
  );
}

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
    peer?: Peer & { reservationId?: string };
    windowVersion?: number;
  },
): Promise<boolean> {
  checkKey(input);
  if (
    !input.sessionId ||
    !integer(input.sessionGeneration) ||
    !integer(input.receivedAt) ||
    (input.windowVersion !== undefined && !integer(input.windowVersion)) ||
    (input.disconnectedAt !== null &&
      (!integer(input.disconnectedAt) || input.disconnectedAt > input.receivedAt)) ||
    (input.peer !== undefined &&
      (!input.peer ||
        input.disconnectedAt === null ||
        (input.peer.reservationId !== undefined && !input.peer.reservationId) ||
        (input.windowVersion !== undefined && !input.peer.reservationId) ||
        !validCrossing(input.disconnectedAt, input.receivedAt, input.peer)))
  )
    throw Error("Invalid resume receipt");
  // A crossing snapshots the peer's bit; resolution sets the peer's bit opposite.
  // Retries stay stable and new crossings open without updating both seats.
  const row = await db
    .prepare(
      `INSERT INTO resume_receipts
         (reservation_id, match_id, generation, disconnected_at, received_at,
          decisive_generation, decisive_disconnected_at, decisive_received_at,
          decisive_peer_reservation_id, decisive_peer_generation, decisive_peer_disconnected_at,
          decisive_epoch, window_version)
       SELECT r.reservation_id, ?5, ?6, ?7, ?8,
              CASE WHEN ?11 IS NOT NULL THEN ?6 END,
              CASE WHEN ?11 IS NOT NULL THEN ?7 END,
              CASE WHEN ?11 IS NOT NULL THEN ?8 END,
              peer.reservation_id, ?11, ?12,
              CASE WHEN ?11 IS NOT NULL THEN coalesce(peer_state.fence_epoch, 0) END,
              CASE WHEN ?11 IS NULL AND ?13 IS NOT NULL THEN ?13 + 1 ELSE 0 END
       FROM sessions s JOIN players p ON p.player_id = s.player_id
       JOIN seat_reservations r ON r.player_id = p.player_id
       JOIN beta_release b ON b.id = 1 JOIN beta_receipt_release v ON v.id = b.id
       LEFT JOIN seat_reservations peer ON ?11 IS NOT NULL AND peer.room_id = r.room_id
         AND peer.seat = CASE r.seat WHEN 'A' THEN 'B' ELSE 'A' END AND peer.confirmed = 1
       LEFT JOIN resume_receipts peer_state ON peer_state.reservation_id = peer.reservation_id
       LEFT JOIN resume_receipts own_state ON own_state.reservation_id = r.reservation_id
       WHERE s.session_id = ?9 AND s.generation = ?10 AND s.player_id = ?1
         AND s.expires_at > ?8 AND p.session_generation = s.generation
         AND r.reservation_id = ?2 AND r.room_id = ?3 AND r.seat = ?4 AND r.confirmed = 1
         AND ((?11 IS NOT NULL AND coalesce(peer_state.window_version, 0) = ?13)
           OR (?11 IS NULL AND (?13 IS NULL OR
             (coalesce(own_state.window_version, 0) = ?13 AND ?13 < 9007199254740991))))
         AND (?11 IS NULL OR (peer.reservation_id IS NOT NULL
           AND (?14 IS NULL OR peer.reservation_id = ?14) AND NOT EXISTS (
           SELECT 1 FROM resume_receipts peer_receipt
           WHERE peer_receipt.reservation_id = peer.reservation_id AND (
             peer_receipt.match_id <> ?5 OR peer_receipt.generation > ?11 OR (
               peer_receipt.generation = ?11 AND peer_receipt.disconnected_at = ?12
               AND peer_receipt.received_at IS NULL
             )
           )
         )))
         AND NOT EXISTS (
           SELECT 1 FROM seat_reservations other
           JOIN resume_receipts evidence ON evidence.reservation_id = other.reservation_id
           WHERE other.room_id = r.room_id AND other.seat = CASE r.seat WHEN 'A' THEN 'B' ELSE 'A' END
             AND evidence.match_id = ?5 AND evidence.decisive_peer_reservation_id = r.reservation_id
             AND evidence.decisive_peer_generation = ?6
         )
         AND NOT EXISTS (
           SELECT 1 FROM resume_receipts both_self
           WHERE both_self.reservation_id = r.reservation_id AND both_self.match_id = ?5
             AND both_self.both_generation = ?6
         )
         AND NOT EXISTS (
           SELECT 1 FROM seat_reservations both_owner
           JOIN resume_receipts both_fence ON both_fence.reservation_id = both_owner.reservation_id
           WHERE both_owner.room_id = r.room_id
             AND both_owner.seat = CASE r.seat WHEN 'A' THEN 'B' ELSE 'A' END
             AND both_fence.match_id = ?5 AND both_fence.both_peer_reservation_id = r.reservation_id
             AND both_fence.both_peer_generation = ?6
         )
         AND NOT EXISTS (
           SELECT 1 FROM resume_receipts current
           JOIN seat_reservations locked_peer ON locked_peer.reservation_id = current.decisive_peer_reservation_id
             AND locked_peer.room_id = r.room_id AND locked_peer.confirmed = 1
             AND locked_peer.seat = CASE r.seat WHEN 'A' THEN 'B' ELSE 'A' END
           JOIN resume_receipts lock_state ON lock_state.reservation_id = locked_peer.reservation_id
           WHERE current.reservation_id = r.reservation_id AND current.match_id = ?5
             AND current.decisive_generation = ?6 AND current.decisive_epoch <> lock_state.fence_epoch
             AND (?11 IS NULL OR (current.decisive_disconnected_at = ?7
               AND current.decisive_peer_reservation_id = peer.reservation_id
               AND current.decisive_peer_generation = ?11 AND current.decisive_peer_disconnected_at = ?12))
         )
       ON CONFLICT (reservation_id) DO UPDATE SET
         generation = excluded.generation,
         disconnected_at = CASE WHEN excluded.generation > resume_receipts.generation
           OR (resume_receipts.disconnected_at IS NULL AND resume_receipts.received_at IS NULL)
           THEN excluded.disconnected_at ELSE resume_receipts.disconnected_at END,
         received_at = CASE WHEN excluded.generation > resume_receipts.generation
           OR (resume_receipts.disconnected_at IS NULL AND resume_receipts.received_at IS NULL)
           THEN excluded.received_at
           WHEN excluded.disconnected_at IS resume_receipts.disconnected_at
             OR (excluded.disconnected_at IS NULL
                 AND excluded.received_at = resume_receipts.disconnected_at)
             THEN min(excluded.received_at, resume_receipts.received_at)
           ELSE resume_receipts.received_at END,
         window_version = CASE WHEN ?11 IS NULL AND ?13 IS NOT NULL
           THEN excluded.window_version ELSE resume_receipts.window_version END,
         decisive_generation = CASE WHEN excluded.decisive_received_at IS NULL
           THEN resume_receipts.decisive_generation ELSE excluded.decisive_generation END,
         decisive_disconnected_at = CASE WHEN excluded.decisive_received_at IS NULL
           THEN resume_receipts.decisive_disconnected_at ELSE excluded.decisive_disconnected_at END,
         decisive_peer_reservation_id = CASE WHEN excluded.decisive_received_at IS NULL
           THEN resume_receipts.decisive_peer_reservation_id ELSE excluded.decisive_peer_reservation_id END,
         decisive_peer_generation = CASE WHEN excluded.decisive_received_at IS NULL
           THEN resume_receipts.decisive_peer_generation ELSE excluded.decisive_peer_generation END,
         decisive_peer_disconnected_at = CASE WHEN excluded.decisive_received_at IS NULL
           THEN resume_receipts.decisive_peer_disconnected_at ELSE excluded.decisive_peer_disconnected_at END,
         decisive_epoch = CASE WHEN excluded.decisive_received_at IS NULL
           OR (excluded.decisive_generation = resume_receipts.decisive_generation
             AND excluded.decisive_disconnected_at = resume_receipts.decisive_disconnected_at
             AND excluded.decisive_peer_reservation_id = resume_receipts.decisive_peer_reservation_id
             AND excluded.decisive_peer_generation = resume_receipts.decisive_peer_generation
             AND excluded.decisive_peer_disconnected_at = resume_receipts.decisive_peer_disconnected_at)
           THEN resume_receipts.decisive_epoch ELSE excluded.decisive_epoch END,
         decisive_received_at = CASE WHEN excluded.decisive_received_at IS NULL
           THEN resume_receipts.decisive_received_at
           WHEN excluded.decisive_generation = resume_receipts.decisive_generation
             AND excluded.decisive_disconnected_at = resume_receipts.decisive_disconnected_at
             AND excluded.decisive_peer_reservation_id = resume_receipts.decisive_peer_reservation_id
             AND excluded.decisive_peer_generation = resume_receipts.decisive_peer_generation
             AND excluded.decisive_peer_disconnected_at = resume_receipts.decisive_peer_disconnected_at
           THEN min(excluded.decisive_received_at, resume_receipts.decisive_received_at)
           ELSE excluded.decisive_received_at END
       WHERE resume_receipts.match_id = excluded.match_id AND (
         excluded.generation > resume_receipts.generation OR (
           excluded.generation = resume_receipts.generation
           AND ((resume_receipts.received_at IS NULL AND resume_receipts.disconnected_at IS NULL)
             OR (resume_receipts.received_at IS NOT NULL AND (
             resume_receipts.disconnected_at IS excluded.disconnected_at
             OR (resume_receipts.disconnected_at IS NULL
                 AND excluded.disconnected_at >= resume_receipts.received_at)
             OR (excluded.disconnected_at IS NULL
                 AND resume_receipts.disconnected_at <= excluded.received_at)
           )))
         )
       ) AND (
         excluded.decisive_received_at IS NULL OR resume_receipts.decisive_received_at IS NULL
         OR excluded.decisive_generation > resume_receipts.decisive_generation
         OR (excluded.decisive_generation = resume_receipts.decisive_generation
           AND excluded.decisive_disconnected_at = resume_receipts.decisive_disconnected_at AND (
             excluded.decisive_peer_reservation_id <> resume_receipts.decisive_peer_reservation_id
             OR excluded.decisive_peer_generation > resume_receipts.decisive_peer_generation
             OR (excluded.decisive_peer_generation = resume_receipts.decisive_peer_generation
               AND excluded.decisive_peer_disconnected_at = resume_receipts.decisive_peer_disconnected_at)
           ))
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
      input.peer?.generation ?? null,
      input.peer?.disconnectedAt ?? null,
      input.peer ? (input.windowVersion ?? 0) : (input.windowVersion ?? null),
      input.peer?.reservationId ?? null,
    )
    .first<{ reservationId: string }>();
  if (row === null) return false;
  if (row.reservationId !== input.reservationId) throw Error("Invalid resume admission result");
  return true;
}

export async function resolveDisconnect(
  db: ReceiptDatabase,
  input: Key & {
    disconnectedAt: number;
    at: number;
    bothMissing?: BothMissing;
    decisive?: BothMissing;
  },
): Promise<"clear" | "protected"> {
  checkKey(input);
  if (!integer(input.disconnectedAt) || !integer(input.at) || input.disconnectedAt > input.at)
    throw Error("Invalid disconnect decision");
  if (
    input.decisive !== undefined &&
    (!input.decisive ||
      !input.decisive.reservationId ||
      input.decisive.reservationId === input.reservationId ||
      input.bothMissing !== undefined ||
      !validCrossing(input.decisive.disconnectedAt, input.at, {
        generation: input.generation,
        disconnectedAt: input.disconnectedAt,
      }) ||
      !integer(input.decisive.generation))
  )
    throw Error("Invalid decisive decision");
  if (input.bothMissing !== undefined) {
    const peer = input.bothMissing;
    if (
      !peer ||
      !peer.reservationId ||
      peer.reservationId === input.reservationId ||
      !integer(peer.generation) ||
      !integer(peer.disconnectedAt) ||
      peer.disconnectedAt <= input.disconnectedAt ||
      peer.disconnectedAt - input.disconnectedAt >= 60_000 ||
      input.at - peer.disconnectedAt !== 10_000 ||
      input.at - input.disconnectedAt <= 60_000
    )
      throw Error("Invalid both-missing decision");
    const row = await db
      .prepare(
        `INSERT INTO resume_receipts
           (reservation_id, match_id, generation, disconnected_at, received_at,
            both_generation, both_disconnected_at, both_peer_reservation_id,
            both_peer_generation, both_peer_disconnected_at)
         SELECT r.reservation_id, ?5, ?6, ?7, NULL, ?6, ?7, peer.reservation_id, ?10, ?11
         FROM seat_reservations r
         JOIN beta_release b ON b.id = 1 JOIN beta_receipt_release v ON v.id = b.id
         JOIN seat_reservations peer ON peer.reservation_id = ?9 AND peer.room_id = r.room_id
           AND peer.seat = CASE r.seat WHEN 'A' THEN 'B' ELSE 'A' END AND peer.confirmed = 1
         LEFT JOIN resume_receipts own ON own.reservation_id = r.reservation_id
         LEFT JOIN resume_receipts peer_state ON peer_state.reservation_id = peer.reservation_id
         WHERE r.player_id = ?1 AND r.reservation_id = ?2 AND r.room_id = ?3
           AND r.seat = ?4 AND r.confirmed = 1
           AND ?11 > ?7 AND ?11 - ?7 < 60000 AND ?8 - ?11 = 10000 AND ?8 - ?7 > 60000
           AND (own.reservation_id IS NULL OR (own.match_id = ?5 AND own.generation <= ?6
             AND (own.generation < ?6 OR own.disconnected_at IS NULL OR own.disconnected_at = ?7)
             AND (own.generation < ?6 OR own.received_at IS NOT NULL OR own.both_generation = ?6
               OR own.disconnected_at IS NULL)
             AND (own.generation <> ?6 OR own.received_at IS NULL OR own.received_at <= ?8
               OR NOT (own.disconnected_at IS ?7
                 OR (own.disconnected_at IS NULL AND own.received_at <= ?7)))
             AND (own.both_generation IS NULL OR own.both_generation < ?6
               OR (own.both_generation = ?6 AND own.both_disconnected_at = ?7
                 AND own.both_peer_reservation_id = ?9 AND own.both_peer_generation = ?10
                 AND own.both_peer_disconnected_at = ?11))))
           AND (peer_state.reservation_id IS NULL OR (peer_state.match_id = ?5
             AND peer_state.generation <= ?10
             AND (peer_state.generation < ?10 OR peer_state.received_at IS NOT NULL
               OR peer_state.disconnected_at IS NULL)
             AND (peer_state.generation < ?10 OR peer_state.disconnected_at IS NULL
               OR peer_state.disconnected_at = ?11)
             AND (peer_state.decisive_generation IS NULL OR peer_state.decisive_generation <> ?10
               OR peer_state.decisive_peer_reservation_id <> ?2
               OR peer_state.decisive_peer_generation <> ?6)))
         ON CONFLICT (reservation_id) DO UPDATE SET
           generation = CASE WHEN excluded.generation > resume_receipts.generation
             THEN excluded.generation ELSE resume_receipts.generation END,
           disconnected_at = CASE WHEN excluded.generation > resume_receipts.generation
             OR (resume_receipts.disconnected_at IS NULL AND resume_receipts.received_at IS NULL)
             THEN excluded.disconnected_at ELSE resume_receipts.disconnected_at END,
           received_at = CASE WHEN excluded.generation > resume_receipts.generation
             THEN NULL ELSE resume_receipts.received_at END,
           both_generation = excluded.both_generation,
           both_disconnected_at = excluded.both_disconnected_at,
           both_peer_reservation_id = excluded.both_peer_reservation_id,
           both_peer_generation = excluded.both_peer_generation,
           both_peer_disconnected_at = excluded.both_peer_disconnected_at
         WHERE resume_receipts.match_id = excluded.match_id
         RETURNING match_id AS matchId, generation, disconnected_at AS disconnectedAt,
                   received_at AS receivedAt, 0 AS decisive`,
      )
      .bind(
        input.playerId,
        input.reservationId,
        input.roomId,
        input.seat,
        input.matchId,
        input.generation,
        input.disconnectedAt,
        input.at,
        peer.reservationId,
        peer.generation,
        peer.disconnectedAt,
      )
      .first<Receipt & { decisive: number }>();
    return decisionResult(row, input);
  }
  const row = await db
    .prepare(
      `INSERT INTO resume_receipts
         (reservation_id, match_id, generation, disconnected_at, received_at, fence_epoch)
       SELECT r.reservation_id, ?5, ?6, ?7, NULL,
              CASE WHEN evidence.reservation_id IS NULL THEN 0 ELSE 1 - evidence.decisive_epoch END
       FROM seat_reservations r
       JOIN beta_release b ON b.id = 1 JOIN beta_receipt_release v ON v.id = b.id
       LEFT JOIN resume_receipts own ON own.reservation_id = r.reservation_id
       LEFT JOIN seat_reservations other ON other.room_id = r.room_id
         AND other.seat = CASE r.seat WHEN 'A' THEN 'B' ELSE 'A' END AND other.confirmed = 1
       LEFT JOIN resume_receipts evidence ON evidence.reservation_id = other.reservation_id
         AND evidence.decisive_peer_reservation_id = ?2 AND evidence.decisive_peer_generation >= ?6
       WHERE r.player_id = ?1 AND r.reservation_id = ?2 AND r.room_id = ?3
         AND r.seat = ?4 AND r.confirmed = 1
         AND (own.reservation_id IS NULL OR (own.match_id = ?5 AND (
           own.received_at IS NOT NULL OR own.disconnected_at IS NOT NULL OR own.generation <= ?6
         )))
         AND (?9 IS NULL OR (
           own.generation IS NULL OR own.generation <= ?6
         ))
         AND (?9 IS NULL OR (
           other.reservation_id = ?9 AND evidence.reservation_id = ?9
           AND evidence.match_id = ?5 AND evidence.decisive_generation = ?10
           AND evidence.decisive_disconnected_at = ?11
           AND evidence.decisive_peer_reservation_id = ?2
           AND evidence.decisive_peer_generation = ?6
           AND evidence.decisive_peer_disconnected_at = ?7
           AND evidence.decisive_received_at = ?8
         ))
         AND own.both_generation IS NOT ?6
         AND NOT EXISTS (
           SELECT 1 FROM seat_reservations both_owner
           JOIN resume_receipts both_fence ON both_fence.reservation_id = both_owner.reservation_id
           WHERE both_owner.room_id = r.room_id
             AND both_owner.seat = CASE r.seat WHEN 'A' THEN 'B' ELSE 'A' END
             AND both_fence.match_id = ?5 AND both_fence.both_peer_reservation_id = r.reservation_id
             AND both_fence.both_peer_generation = ?6
         )
         AND (?8 - ?7 <= 60000 OR evidence.reservation_id IS NOT NULL)
         AND (evidence.reservation_id IS NULL OR
           (evidence.match_id = ?5 AND evidence.decisive_peer_generation = ?6
             AND evidence.decisive_peer_disconnected_at = ?7 AND evidence.decisive_received_at = ?8))
         AND (evidence.reservation_id IS NOT NULL OR own.reservation_id IS NULL
           OR own.generation <> ?6 OR own.received_at IS NULL OR own.received_at <= ?8
           OR NOT (own.disconnected_at IS ?7
             OR (own.disconnected_at IS NULL AND own.received_at <= ?7)))
       ON CONFLICT (reservation_id) DO UPDATE SET
         generation = CASE WHEN excluded.generation > resume_receipts.generation
           THEN excluded.generation ELSE resume_receipts.generation END,
         disconnected_at = CASE WHEN excluded.generation > resume_receipts.generation
           OR (excluded.generation = resume_receipts.generation
             AND resume_receipts.disconnected_at IS NULL AND resume_receipts.received_at IS NULL)
           THEN excluded.disconnected_at ELSE resume_receipts.disconnected_at END,
         received_at = CASE WHEN excluded.generation > resume_receipts.generation
           THEN NULL ELSE resume_receipts.received_at END,
         fence_epoch = CASE WHEN EXISTS (
           SELECT 1 FROM seat_reservations other
           JOIN resume_receipts evidence ON evidence.reservation_id = other.reservation_id
           WHERE other.room_id = ?3 AND other.seat = CASE ?4 WHEN 'A' THEN 'B' ELSE 'A' END
             AND other.confirmed = 1 AND evidence.match_id = ?5
             AND evidence.decisive_peer_reservation_id = ?2
             AND evidence.decisive_peer_generation = ?6
             AND evidence.decisive_peer_disconnected_at = ?7
             AND evidence.decisive_received_at = ?8
         ) THEN excluded.fence_epoch ELSE resume_receipts.fence_epoch END
       WHERE resume_receipts.match_id = excluded.match_id
       RETURNING match_id AS matchId, generation, disconnected_at AS disconnectedAt,
                 received_at AS receivedAt,
                 EXISTS (
                   SELECT 1 FROM seat_reservations other
                   JOIN resume_receipts evidence ON evidence.reservation_id = other.reservation_id
                   WHERE other.room_id = ?3 AND other.seat = CASE ?4 WHEN 'A' THEN 'B' ELSE 'A' END
                     AND other.confirmed = 1 AND evidence.match_id = ?5
                     AND evidence.decisive_peer_reservation_id = ?2
                     AND evidence.decisive_peer_generation = ?6
                     AND evidence.decisive_peer_disconnected_at = ?7
                     AND evidence.decisive_received_at = ?8
                 ) AS decisive`,
    )
    .bind(
      input.playerId,
      input.reservationId,
      input.roomId,
      input.seat,
      input.matchId,
      input.generation,
      input.disconnectedAt,
      input.at,
      input.decisive?.reservationId ?? null,
      input.decisive?.generation ?? null,
      input.decisive?.disconnectedAt ?? null,
    )
    .first<Receipt & { decisive: number }>();
  return decisionResult(row, input);
}

function decisionResult(
  row: (Receipt & { decisive: number }) | null,
  input: Key & { disconnectedAt: number; at: number },
): "clear" | "protected" {
  if (
    row === null ||
    row.matchId !== input.matchId ||
    !integer(row.generation) ||
    (row.disconnectedAt !== null && !integer(row.disconnectedAt)) ||
    (row.receivedAt !== null && !integer(row.receivedAt)) ||
    (row.receivedAt === null && row.disconnectedAt === null) ||
    (row.disconnectedAt !== null &&
      row.receivedAt !== null &&
      row.disconnectedAt > row.receivedAt) ||
    (row.decisive !== 0 && row.decisive !== 1)
  )
    throw Error("Unable to resolve disconnect receipt or invalid chronology");
  const protects =
    row.generation === input.generation &&
    row.receivedAt !== null &&
    (row.disconnectedAt === input.disconnectedAt ||
      (row.disconnectedAt === null && row.receivedAt <= input.disconnectedAt));
  if (protects && row.receivedAt! > input.at) {
    if (row.decisive === 1) return "clear";
    throw Error("Invalid receipt chronology");
  }
  return protects ? "protected" : "clear";
}

export async function advanceResumeWindow(
  db: ReceiptDatabase,
  input: Key & {
    disconnectedAt: number;
    at: number;
    peer: PeerKey;
    windowVersion: number;
  },
): Promise<void> {
  checkKey(input);
  if (
    !input.peer ||
    !input.peer.reservationId ||
    input.peer.reservationId === input.reservationId ||
    !integer(input.peer.generation) ||
    !integer(input.windowVersion) ||
    input.windowVersion >= Number.MAX_SAFE_INTEGER ||
    input.peer.disconnectedAt <= input.disconnectedAt ||
    !validCrossing(input.peer.disconnectedAt, input.at, {
      generation: input.generation,
      disconnectedAt: input.disconnectedAt,
    })
  )
    throw Error("Invalid resume window advance");
  const row = await db
    .prepare(
      `INSERT INTO resume_receipts
         (reservation_id, match_id, generation, disconnected_at, received_at, window_version)
       SELECT r.reservation_id, ?5, ?6, NULL, NULL, ?12 + 1
       FROM seat_reservations r
       JOIN beta_release b ON b.id = 1 JOIN beta_receipt_release v ON v.id = b.id
       JOIN seat_reservations peer ON peer.reservation_id = ?9 AND peer.room_id = r.room_id
         AND peer.seat = CASE r.seat WHEN 'A' THEN 'B' ELSE 'A' END AND peer.confirmed = 1
       LEFT JOIN resume_receipts own ON own.reservation_id = r.reservation_id
       LEFT JOIN resume_receipts peer_state ON peer_state.reservation_id = peer.reservation_id
       WHERE r.player_id = ?1 AND r.reservation_id = ?2 AND r.room_id = ?3
         AND r.seat = ?4 AND r.confirmed = 1
         AND coalesce(own.window_version, 0) = ?12
         AND (own.reservation_id IS NULL OR (own.match_id = ?5 AND own.generation <= ?6
           AND (own.generation < ?6 OR own.disconnected_at IS NULL OR own.disconnected_at = ?7)
           AND (own.generation < ?6 OR own.received_at IS NOT NULL OR own.disconnected_at IS NULL)
           AND own.both_generation IS NOT ?6))
         AND (peer_state.reservation_id IS NULL OR (peer_state.match_id = ?5
           AND peer_state.generation <= ?10
           AND (peer_state.generation < ?10 OR peer_state.disconnected_at IS NULL
             OR peer_state.disconnected_at = ?11)
           AND (peer_state.generation < ?10 OR peer_state.received_at IS NOT NULL
             OR peer_state.disconnected_at IS NULL)
           AND peer_state.both_generation IS NOT ?10
           AND NOT (peer_state.decisive_generation IS ?10
             AND peer_state.decisive_disconnected_at IS ?11
             AND peer_state.decisive_peer_reservation_id IS ?2
             AND peer_state.decisive_peer_generation IS ?6
             AND peer_state.decisive_peer_disconnected_at IS ?7)))
       ON CONFLICT (reservation_id) DO UPDATE SET window_version = excluded.window_version
       WHERE resume_receipts.window_version = ?12
       RETURNING reservation_id AS reservationId, window_version AS version`,
    )
    .bind(
      input.playerId,
      input.reservationId,
      input.roomId,
      input.seat,
      input.matchId,
      input.generation,
      input.disconnectedAt,
      input.at,
      input.peer.reservationId,
      input.peer.generation,
      input.peer.disconnectedAt,
      input.windowVersion,
    )
    .first<{ reservationId: string; version: number }>();
  if (!row || row.reservationId !== input.reservationId || row.version !== input.windowVersion + 1)
    throw Error("Unable to advance resume window");
}

export async function readDecisiveResume(
  db: ReceiptDatabase,
  input: Key & { disconnectedAt: number; peer: Peer },
): Promise<number | null> {
  return (await readWindow(db, input)).receivedAt;
}

export async function readResumeWindow(
  db: ReceiptDatabase,
  input: Key & { disconnectedAt: number; peer: PeerKey },
): Promise<{ receivedAt: number | null; version: number }> {
  if (!input.peer?.reservationId || input.peer.reservationId === input.reservationId)
    throw Error("Invalid resume window peer");
  return readWindow(db, input);
}

async function readWindow(
  db: ReceiptDatabase,
  input: Key & { disconnectedAt: number; peer: Peer & { reservationId?: string } },
): Promise<{ receivedAt: number | null; version: number }> {
  checkKey(input);
  if (
    !integer(input.disconnectedAt) ||
    !input.peer ||
    !integer(input.peer.generation) ||
    !integer(input.peer.disconnectedAt)
  )
    throw Error("Invalid decisive receipt key");
  const row = await db
    .prepare(
      `SELECT peer.reservation_id AS peerReservationId, peer.confirmed AS peerConfirmed,
              receipt.match_id AS matchId, receipt.generation,
              receipt.disconnected_at AS disconnectedAt, receipt.received_at AS receivedAt,
              receipt.window_version AS ownVersion,
              peer_state.match_id AS peerMatchId, peer_state.generation AS peerGeneration,
              peer_state.disconnected_at AS peerDisconnectedAt,
              peer_state.received_at AS peerReceivedAt, peer_state.window_version AS peerVersion,
              receipt.decisive_generation AS decisiveGeneration,
              receipt.decisive_disconnected_at AS decisiveDisconnectedAt,
              receipt.decisive_received_at AS decisiveReceivedAt,
              receipt.decisive_peer_reservation_id AS decisivePeerReservationId,
              receipt.decisive_peer_generation AS decisivePeerGeneration,
              receipt.decisive_peer_disconnected_at AS decisivePeerDisconnectedAt,
              receipt.decisive_epoch AS decisiveEpoch
       FROM seat_reservations r
       JOIN beta_release b ON b.id = 1 JOIN beta_receipt_release v ON v.id = b.id
       LEFT JOIN seat_reservations peer ON peer.room_id = r.room_id
         AND peer.seat = CASE r.seat WHEN 'A' THEN 'B' ELSE 'A' END
       LEFT JOIN resume_receipts receipt ON receipt.reservation_id = r.reservation_id
       LEFT JOIN resume_receipts peer_state ON peer_state.reservation_id = peer.reservation_id
       WHERE r.player_id = ?1 AND r.reservation_id = ?2 AND r.room_id = ?3
         AND r.seat = ?4 AND r.confirmed = 1`,
    )
    .bind(input.playerId, input.reservationId, input.roomId, input.seat)
    .first<{
      peerReservationId: string | null;
      peerConfirmed: number | null;
      matchId: string | null;
      generation: number | null;
      disconnectedAt: number | null;
      receivedAt: number | null;
      ownVersion: number | null;
      peerMatchId: string | null;
      peerGeneration: number | null;
      peerDisconnectedAt: number | null;
      peerReceivedAt: number | null;
      peerVersion: number | null;
      decisiveGeneration: number | null;
      decisiveDisconnectedAt: number | null;
      decisiveReceivedAt: number | null;
      decisivePeerReservationId: string | null;
      decisivePeerGeneration: number | null;
      decisivePeerDisconnectedAt: number | null;
      decisiveEpoch: number | null;
    }>();
  if (
    !row ||
    typeof row.peerReservationId !== "string" ||
    !row.peerReservationId ||
    row.peerConfirmed !== 1 ||
    (input.peer.reservationId !== undefined && row.peerReservationId !== input.peer.reservationId)
  )
    throw Error("Unable to read decisive receipt");
  if (
    row.peerMatchId === null
      ? row.peerGeneration !== null ||
        row.peerDisconnectedAt !== null ||
        row.peerReceivedAt !== null ||
        row.peerVersion !== null
      : !row.peerMatchId ||
        (input.peer.reservationId !== undefined && row.peerMatchId !== input.matchId) ||
        row.peerGeneration === null ||
        !integer(row.peerGeneration) ||
        row.peerVersion === null ||
        !integer(row.peerVersion) ||
        (row.peerDisconnectedAt !== null && !integer(row.peerDisconnectedAt)) ||
        (row.peerReceivedAt !== null && !integer(row.peerReceivedAt)) ||
        (row.peerDisconnectedAt === null && row.peerReceivedAt === null && row.peerVersion === 0) ||
        (row.peerDisconnectedAt !== null &&
          row.peerReceivedAt !== null &&
          row.peerReceivedAt < row.peerDisconnectedAt)
  )
    throw Error("Invalid resume window peer state");
  const version = row.peerVersion ?? 0;
  if (row.matchId === null) {
    if (
      row.generation !== null ||
      row.disconnectedAt !== null ||
      row.receivedAt !== null ||
      row.ownVersion !== null ||
      row.decisiveGeneration !== null ||
      row.decisiveDisconnectedAt !== null ||
      row.decisiveReceivedAt !== null ||
      row.decisivePeerReservationId !== null ||
      row.decisivePeerGeneration !== null ||
      row.decisivePeerDisconnectedAt !== null ||
      row.decisiveEpoch !== null
    )
      throw Error("Invalid decisive receipt");
    return { receivedAt: null, version };
  }
  if (
    row.matchId !== input.matchId ||
    row.generation === null ||
    !integer(row.generation) ||
    row.ownVersion === null ||
    !integer(row.ownVersion) ||
    (row.disconnectedAt !== null && !integer(row.disconnectedAt)) ||
    (row.receivedAt !== null && !integer(row.receivedAt)) ||
    (row.receivedAt === null && row.disconnectedAt === null && row.ownVersion === 0) ||
    (row.receivedAt !== null && row.disconnectedAt !== null && row.receivedAt < row.disconnectedAt)
  )
    throw Error("Invalid decisive receipt");
  if (row.decisiveReceivedAt === null) {
    if (
      row.decisiveGeneration !== null ||
      row.decisiveDisconnectedAt !== null ||
      row.decisivePeerReservationId !== null ||
      row.decisivePeerGeneration !== null ||
      row.decisivePeerDisconnectedAt !== null ||
      row.decisiveEpoch !== null
    )
      throw Error("Invalid decisive receipt");
    return { receivedAt: null, version };
  }
  if (
    row.decisiveGeneration === null ||
    !integer(row.decisiveGeneration) ||
    row.decisiveGeneration > row.generation ||
    row.decisiveDisconnectedAt === null ||
    typeof row.decisivePeerReservationId !== "string" ||
    !row.decisivePeerReservationId ||
    row.decisivePeerReservationId === input.reservationId ||
    row.decisivePeerGeneration === null ||
    row.decisivePeerDisconnectedAt === null ||
    (row.decisiveEpoch !== 0 && row.decisiveEpoch !== 1) ||
    !validCrossing(row.decisiveDisconnectedAt, row.decisiveReceivedAt, {
      generation: row.decisivePeerGeneration,
      disconnectedAt: row.decisivePeerDisconnectedAt,
    })
  )
    throw Error("Invalid decisive receipt");
  const receivedAt =
    row.decisiveGeneration === input.generation &&
    row.decisiveDisconnectedAt === input.disconnectedAt &&
    row.decisivePeerReservationId === row.peerReservationId &&
    row.decisivePeerGeneration === input.peer.generation &&
    row.decisivePeerDisconnectedAt === input.peer.disconnectedAt
      ? row.decisiveReceivedAt
      : null;
  return { receivedAt, version };
}
