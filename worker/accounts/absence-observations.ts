interface AbsenceDatabase {
  prepare(sql: string): {
    bind(...values: (string | number | null)[]): {
      first<T>(): Promise<T | null>;
      all(): Promise<{ results: unknown[] }>;
    };
  };
}

export type AbsenceObservation = {
  seat: "A" | "B";
  playerId: string;
  reservationId: string;
  generation: number;
  observedAt: number;
};

type Seat = Omit<AbsenceObservation, "observedAt">;

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function checkSeats(seats: readonly Seat[]) {
  if (!Array.isArray(seats) || seats.length < 1 || seats.length > 2)
    throw Error("Invalid absence seats");
  const names = new Set<string>();
  const players = new Set<string>();
  const reservations = new Set<string>();
  for (const seat of seats) {
    if (
      !seat ||
      (seat.seat !== "A" && seat.seat !== "B") ||
      !identifier(seat.playerId) ||
      !identifier(seat.reservationId) ||
      !integer(seat.generation) ||
      names.has(seat.seat) ||
      players.has(seat.playerId) ||
      reservations.has(seat.reservationId)
    )
      throw Error("Invalid absence seat");
    names.add(seat.seat);
    players.add(seat.playerId);
    reservations.add(seat.reservationId);
  }
}

export async function recordAbsences(
  db: AbsenceDatabase,
  input: { roomId: string; matchId: string | null; observations: readonly AbsenceObservation[] },
): Promise<boolean> {
  if (!input || !identifier(input.roomId) || (input.matchId !== null && !identifier(input.matchId)))
    throw Error("Invalid absence context");
  checkSeats(input.observations);
  if (input.observations.some((observation) => !integer(observation.observedAt)))
    throw Error("Invalid absence time");

  const values: (string | number | null)[] = [input.roomId, input.matchId];
  const tuples = input.observations.map((observation) => {
    const start = values.length + 1;
    values.push(
      observation.seat,
      observation.playerId,
      observation.reservationId,
      observation.generation,
      observation.observedAt,
    );
    return `(?${start}, ?${start + 1}, ?${start + 2}, ?${start + 3}, ?${start + 4})`;
  });
  const marker = `EXISTS (SELECT 1 FROM beta_release b
    JOIN beta_receipt_release v ON v.id = b.id WHERE b.id = 1)`;
  // A constraint failure makes missing identity or corrupt evidence visible even without eligible seats.
  const result = await db
    .prepare(
      `WITH requested(seat, player_id, reservation_id, generation, observed_at) AS
         (VALUES ${tuples.join(", ")}),
       checked AS MATERIALIZED (
         SELECT q.*, r.player_id AS live_player, r.room_id AS live_room,
           r.seat AS live_seat, r.confirmed AS live_confirmed,
           o.reservation_id AS old_id, o.match_id AS old_match,
           o.generation AS old_generation, o.observed_at AS old_time,
           CASE WHEN o.reservation_id IS NOT NULL AND (
             typeof(o.reservation_id) <> 'text' OR length(o.reservation_id) = 0 OR
             (o.match_id IS NOT NULL AND (typeof(o.match_id) <> 'text' OR length(o.match_id) = 0)) OR
             typeof(o.generation) <> 'integer' OR o.generation NOT BETWEEN 0 AND 9007199254740991 OR
             typeof(o.observed_at) <> 'integer' OR o.observed_at NOT BETWEEN 0 AND 9007199254740991
           ) THEN 1 ELSE 0 END AS corrupt
         FROM requested q
         LEFT JOIN seat_reservations r ON r.reservation_id = q.reservation_id
         LEFT JOIN absence_observations o ON o.reservation_id = q.reservation_id
       ), eligible AS MATERIALIZED (
         SELECT * FROM checked
         WHERE live_player = player_id AND live_room = ?1 AND live_seat = seat AND live_confirmed = 1
           AND corrupt = 0 AND (old_id IS NULL OR (
             (old_match IS NULL OR ?2 IS NULL OR old_match = ?2) AND
             (generation = old_generation OR
               (generation > old_generation AND old_match IS NOT NULL AND old_match = ?2
                 AND observed_at >= old_time))
           ))
       )
       INSERT INTO absence_observations (reservation_id, match_id, generation, observed_at)
       SELECT reservation_id, ?2, generation, observed_at FROM eligible
       WHERE (SELECT count(*) FROM eligible) = ${input.observations.length} AND ${marker}
       UNION ALL
       SELECT NULL, NULL, 0, 0
       WHERE NOT ${marker} OR EXISTS (SELECT 1 FROM checked WHERE corrupt = 1)
       ON CONFLICT (reservation_id) DO UPDATE SET
         match_id = coalesce(absence_observations.match_id, excluded.match_id),
         generation = excluded.generation,
         observed_at = CASE WHEN excluded.generation > absence_observations.generation
           THEN excluded.observed_at ELSE min(absence_observations.observed_at, excluded.observed_at) END
       RETURNING reservation_id`,
    )
    .bind(...values)
    .first<{ reservation_id: string }>();
  if (result === null) return false;
  if (
    !result ||
    !input.observations.some((observation) => observation.reservationId === result.reservation_id)
  )
    throw Error("Invalid absence write response");
  return true;
}

export async function readAbsences(
  db: AbsenceDatabase,
  input: { roomId: string; matchId: string; seats: readonly Seat[] },
): Promise<Partial<Record<"A" | "B", number>>> {
  if (!input || !identifier(input.roomId) || !identifier(input.matchId))
    throw Error("Invalid absence context");
  checkSeats(input.seats);
  const values: (string | number | null)[] = [input.roomId];
  const tuples = input.seats.map((seat) => {
    const start = values.length + 1;
    values.push(seat.seat, seat.playerId, seat.reservationId, seat.generation);
    return `(?${start}, ?${start + 1}, ?${start + 2}, ?${start + 3})`;
  });
  const result = await db
    .prepare(
      `WITH requested(seat, player_id, reservation_id, generation) AS (VALUES ${tuples.join(", ")})
       SELECT q.seat, r.player_id AS live_player, r.room_id AS live_room,
         r.seat AS live_seat, r.confirmed AS live_confirmed, r.reservation_id AS live_id,
         o.reservation_id AS observed_id, o.match_id, o.generation, o.observed_at,
         typeof(o.generation) AS generation_type, typeof(o.observed_at) AS time_type,
         EXISTS (SELECT 1 FROM beta_release b JOIN beta_receipt_release v ON v.id = b.id
           WHERE b.id = 1) AS marker
       FROM requested q
       LEFT JOIN seat_reservations r ON r.reservation_id = q.reservation_id AND r.room_id = ?1
       LEFT JOIN absence_observations o ON o.reservation_id = q.reservation_id`,
    )
    .bind(...values)
    .all();
  if (!result || !Array.isArray(result.results) || result.results.length !== input.seats.length)
    throw Error("Invalid absence read response");
  const times: Partial<Record<"A" | "B", number>> = {};
  const seen = new Set<string>();
  for (const value of result.results) {
    if (!value || typeof value !== "object") throw Error("Invalid absence read row");
    const row = value as Record<string, unknown>;
    const seat = input.seats.find((item) => item.seat === row.seat);
    if (
      !seat ||
      seen.has(seat.seat) ||
      row.marker !== 1 ||
      row.live_id !== seat.reservationId ||
      row.live_player !== seat.playerId ||
      row.live_room !== input.roomId ||
      row.live_seat !== seat.seat ||
      row.live_confirmed !== 1
    )
      throw Error("Unconfirmed absence seat");
    seen.add(seat.seat);
    if (row.observed_id === null) {
      if (
        row.match_id !== null ||
        row.generation !== null ||
        row.observed_at !== null ||
        row.generation_type !== "null" ||
        row.time_type !== "null"
      )
        throw Error("Invalid absent observation");
      continue;
    }
    if (
      row.observed_id !== seat.reservationId ||
      (row.match_id !== null && !identifier(row.match_id)) ||
      row.generation_type !== "integer" ||
      row.time_type !== "integer" ||
      !integer(row.generation) ||
      !integer(row.observed_at) ||
      (row.match_id !== null && row.match_id !== input.matchId) ||
      row.generation > seat.generation
    )
      throw Error("Invalid absence observation");
    if (row.generation === seat.generation) times[seat.seat] = row.observed_at;
  }
  return times;
}

/** 訂正後と異なる切断時刻で復帰を受け付けた、または敗北を判定した記録が残っているか。 */
export async function contradictsReceipts(
  db: AbsenceDatabase,
  input: { matchId: string; seats: readonly (Seat & { disconnectedAt: number | null })[] },
): Promise<boolean> {
  if (!input || !identifier(input.matchId) || input.seats?.length !== 2)
    throw Error("Invalid absence context");
  checkSeats(input.seats);
  const [a, b] = input.seats;
  for (const { disconnectedAt } of input.seats)
    if (disconnectedAt !== null && !integer(disconnectedAt)) throw Error("Invalid absence time");
  const row = await db
    .prepare(
      `WITH clock(id, generation, at, peer_id, peer_generation, peer_at) AS
         (VALUES (?2, ?3, ?4, ?5, ?6, ?7), (?5, ?6, ?7, ?2, ?3, ?4))
       SELECT count(*) AS conflicts FROM clock c
       JOIN resume_receipts x ON x.reservation_id = c.id
       WHERE x.match_id <> ?1
         OR (x.generation = c.generation AND (
           (x.disconnected_at IS NOT NULL AND x.disconnected_at IS NOT c.at)
           OR (x.disconnected_at IS NULL AND x.received_at > c.at)))
         OR (x.decisive_generation = c.generation AND x.decisive_disconnected_at IS NOT c.at)
         OR (x.both_generation = c.generation AND x.both_disconnected_at IS NOT c.at)
         OR (x.decisive_peer_reservation_id = c.peer_id AND x.decisive_peer_generation = c.peer_generation
           AND x.decisive_peer_disconnected_at IS NOT c.peer_at)
         OR (x.both_peer_reservation_id = c.peer_id AND x.both_peer_generation = c.peer_generation
           AND x.both_peer_disconnected_at IS NOT c.peer_at)`,
    )
    .bind(
      input.matchId,
      a.reservationId,
      a.generation,
      a.disconnectedAt,
      b.reservationId,
      b.generation,
      b.disconnectedAt,
    )
    .first<{ conflicts: number }>();
  if (!row || !integer(row.conflicts)) throw Error("Invalid receipt comparison");
  return row.conflicts > 0;
}
