interface AdmissionDatabase {
  prepare(sql: string): {
    bind(...values: (string | number | null)[]): {
      first<T>(): Promise<T | null>;
    };
  };
}

const perMinute = { create: 5, invite: 12, connect: 15 };

export async function admit(
  db: AdmissionDatabase,
  playerId: string,
  kind: "create" | "invite" | "connect",
  now: number,
): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO admission_windows (player_id, kind, minute, attempts)
       VALUES (?, ?, ?, 1)
       ON CONFLICT (player_id, kind) DO UPDATE SET
         minute = excluded.minute,
         attempts = CASE WHEN excluded.minute > minute THEN 1 ELSE attempts + 1 END
       WHERE excluded.minute > minute OR (excluded.minute = minute AND attempts < ?)
       RETURNING attempts`,
    )
    .bind(playerId, kind, Math.floor(now / 60_000), perMinute[kind])
    .first();
  return row !== null;
}

interface Capacity {
  matchesLeft: number;
  tablesLeft: number;
  resources: readonly {
    remaining: number;
    // 他用途、進行卓の次局・復帰・精算、清掃、計測遅延の予備を合算する。
    reserved: number;
    perMatch: number;
    perResume: number;
  }[];
}

export function hasCapacity(
  kind: "create" | "start" | "rematch" | "resume",
  { matchesLeft, tablesLeft, resources }: Capacity,
): boolean {
  if (resources.length === 0) return false;
  if (kind === "resume") return resources.every((r) => r.remaining >= r.perResume);
  return (
    matchesLeft >= 1 &&
    tablesLeft >= 1 &&
    resources.every((r) => r.remaining - r.reserved >= r.perMatch)
  );
}

export class CapacityUnavailable extends Error {
  name = "CapacityUnavailable";
}

export function isGuestCapacityError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("guest capacity reached");
}

export function isRoomCapacityError(error: unknown): boolean {
  return (
    error instanceof CapacityUnavailable ||
    (error instanceof Error && error.message.includes("room capacity reached"))
  );
}

export function isRematchCapacityError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === "rematch capacity reached" ||
      error.message.startsWith("D1_ERROR: rematch capacity reached: SQLITE_CONSTRAINT"))
  );
}

type CapacityRow = {
  day: number;
  starts: number;
  nextHandDay: number;
  nextHands: number;
  budget: string | null;
};

type CapacityState = {
  row: CapacityRow;
  dailyLimit: number;
  resources: string;
  tableLimit: number | null;
};

const nonnegative = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function capacityState(row: CapacityRow, now: number): CapacityState | null {
  if (!nonnegative(now)) return null;
  const day = Math.floor(now / 86_400_000);
  if (
    !nonnegative(row.day) ||
    !nonnegative(row.starts) ||
    !nonnegative(row.nextHandDay) ||
    !nonnegative(row.nextHands) ||
    row.day > day ||
    row.nextHandDay > day
  )
    return null;
  if (row.budget === null)
    return {
      row,
      dailyLimit: Number.MAX_SAFE_INTEGER,
      resources: "[]",
      tableLimit: null,
    };
  if (typeof row.budget !== "string") return null;
  let budget: unknown;
  try {
    budget = JSON.parse(row.budget);
  } catch {
    return null;
  }
  if (!budget || typeof budget !== "object") return null;
  const data = budget as Record<string, unknown>;
  if (
    data.day !== day ||
    !nonnegative(data.matches) ||
    !nonnegative(data.tables) ||
    !Array.isArray(data.resources) ||
    data.resources.length === 0
  )
    return null;
  const resources: (Capacity["resources"][number] & { perNextHand: number })[] = [];
  for (const resource of data.resources) {
    if (!resource || typeof resource !== "object") return null;
    const {
      remaining,
      reserved,
      perMatch,
      perResume,
      perNextHand = 0,
    } = resource as Record<string, unknown>;
    if (
      !nonnegative(remaining) ||
      !nonnegative(reserved) ||
      !nonnegative(perMatch) ||
      perMatch === 0 ||
      !nonnegative(perResume) ||
      !nonnegative(perNextHand)
    )
      return null;
    resources.push({ remaining, reserved, perMatch, perResume, perNextHand });
  }
  const starts = row.day === day ? row.starts : 0;
  const open = hasCapacity("start", {
    matchesLeft: data.matches - starts,
    tablesLeft: data.tables,
    resources,
  });
  // SQLには検査済みの整数だけを渡し、重複キーや指数表記の解釈の違いを避ける。
  return {
    row,
    dailyLimit: open ? data.matches : 0,
    resources: JSON.stringify(resources),
    tableLimit: data.tables,
  };
}

// 開始数と次局数を別々の上限に換算せず、書き込み時の組み合わせで1戦分を判定する。
// 左辺は非負の和。SQLiteの整数範囲を超える場合も右辺の安全整数より常に大きい。
export const admissibleCapacity = `EXISTS (
  SELECT 1 FROM admission_capacity c WHERE c.id = 1 AND c.budget IS ? AND c.day <= ?
    AND (CASE WHEN c.day = ? THEN c.starts ELSE 0 END) < ?
    AND c.next_hand_day <= ?
    AND NOT EXISTS (
      SELECT 1 FROM json_each(?) AS r
      WHERE (CASE WHEN c.day = ? THEN c.starts + 1 ELSE 1 END) * json_extract(r.value, '$.perMatch')
          + (CASE WHEN c.next_hand_day = ? THEN c.next_hands ELSE 0 END) * json_extract(r.value, '$.perNextHand')
          > json_extract(r.value, '$.remaining') - json_extract(r.value, '$.reserved')
    )
    AND (c.budget IS NULL OR (SELECT count(DISTINCT room_id) FROM seat_reservations) <= ?)
)`;

export function capacityBindings(state: CapacityState, now: number, ownTable: boolean) {
  const day = Math.floor(now / 86_400_000);
  const tableLimit = state.tableLimit === null ? null : state.tableLimit - (ownTable ? 0 : 1);
  return [
    state.row.budget,
    day,
    day,
    state.dailyLimit,
    day,
    state.resources,
    day,
    day,
    tableLimit,
  ] as const;
}

export async function createCapacity(
  db: AdmissionDatabase,
  now: number,
): Promise<CapacityState | null> {
  const row = await db
    .prepare(`SELECT day, starts, next_hand_day AS nextHandDay, next_hands AS nextHands, budget
              FROM admission_capacity WHERE id = 1`)
    .bind()
    .first<CapacityRow>();
  const state = row && capacityState(row, now);
  return state?.dailyLimit ? state : null;
}

type StartSeat = { startDay: number | null; startHost: string | null };

async function startState(
  db: AdmissionDatabase,
  roomId: string,
  hostReservationId: string,
  visitorReservationId: string,
  now: number,
) {
  const row = await db
    .prepare(
      `SELECT c.day, c.starts, c.next_hand_day AS nextHandDay, c.next_hands AS nextHands,
              c.budget, b.start_day AS startDay, b.start_host AS startHost
       FROM admission_capacity c JOIN seat_reservations b ON b.room_id = ?
       JOIN seat_reservations a ON a.room_id = b.room_id
       WHERE c.id = 1 AND b.reservation_id = ? AND b.seat = 'B' AND b.confirmed = 1
         AND a.reservation_id = ? AND a.seat = 'A' AND a.confirmed = 1`,
    )
    .bind(roomId, visitorReservationId, hostReservationId)
    .first<CapacityRow & StartSeat>();
  if (!row) return null;
  const capacity = capacityState(row, now);
  return capacity && { ...capacity, seat: { startDay: row.startDay, startHost: row.startHost } };
}

export async function admitStart(
  db: AdmissionDatabase,
  roomId: string,
  hostReservationId: string,
  visitorReservationId: string,
  now: number,
): Promise<boolean> {
  const state = await startState(db, roomId, hostReservationId, visitorReservationId, now);
  if (!state) return false;
  const { seat } = state;
  const day = Math.floor(now / 86_400_000);
  if (
    seat.startDay !== null &&
    (!nonnegative(seat.startDay) ||
      seat.startDay > day ||
      seat.startDay > state.row.day ||
      (seat.startDay === state.row.day && state.row.starts === 0))
  )
    return false;
  if (seat.startDay === day && seat.startHost === hostReservationId) return true;
  if (state.dailyLimit === 0) return false;
  const started = await db
    .prepare(
      `UPDATE seat_reservations SET start_day = ?, start_host = ?
       WHERE room_id = ? AND reservation_id = ? AND seat = 'B' AND confirmed = 1
         AND start_day IS ? AND start_host IS ?
         AND EXISTS (SELECT 1 FROM seat_reservations a WHERE a.room_id = ?
           AND a.reservation_id = ? AND a.seat = 'A' AND a.confirmed = 1)
         AND ${admissibleCapacity}
       RETURNING reservation_id`,
    )
    .bind(
      day,
      hostReservationId,
      roomId,
      visitorReservationId,
      seat.startDay,
      seat.startHost,
      roomId,
      hostReservationId,
      ...capacityBindings(state, now, true),
    )
    .first();
  if (started) return true;
  const current = await startState(db, roomId, hostReservationId, visitorReservationId, now);
  return (
    current?.seat.startDay === day &&
    current.seat.startHost === hostReservationId &&
    current.row.day === day &&
    current.row.starts > 0
  );
}

export async function reserveNextHand(
  db: AdmissionDatabase,
  roomId: string,
  hostReservationId: string,
  visitorReservationId: string,
  intervalId: number,
  now: number,
): Promise<void> {
  if (!nonnegative(now) || !nonnegative(intervalId) || intervalId === 0) return;
  const day = Math.floor(now / 86_400_000);
  await db
    .prepare(
      `UPDATE seat_reservations SET interval_host = ?, interval_id = ?, interval_day = ?
       WHERE room_id = ? AND reservation_id = ? AND seat = 'B' AND confirmed = 1
         AND (interval_id IS NULL OR interval_host IS NOT ? OR interval_id < ?)
         AND EXISTS (SELECT 1 FROM seat_reservations a WHERE a.room_id = ?
           AND a.reservation_id = ? AND a.seat = 'A' AND a.confirmed = 1)
         AND EXISTS (SELECT 1 FROM admission_capacity c WHERE c.id = 1
           AND c.day <= ? AND c.next_hand_day <= ?
           AND (c.next_hand_day < ? OR c.next_hands < 9007199254740991))
       RETURNING reservation_id`,
    )
    .bind(
      hostReservationId,
      intervalId,
      day,
      roomId,
      visitorReservationId,
      hostReservationId,
      intervalId,
      roomId,
      hostReservationId,
      day,
      day,
      day,
    )
    .first();
}
