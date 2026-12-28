interface AdmissionDatabase {
  prepare(sql: string): {
    bind(...values: (string | number)[]): {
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
