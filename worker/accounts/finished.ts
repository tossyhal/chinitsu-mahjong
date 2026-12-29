import { recordResult } from "./results.ts";
import { noticeLifetimeMs } from "./retention.ts";
import type { GameMode } from "./seats.ts";

export type FinishedResult = {
  kind: "surrender" | "disconnect" | "settled";
  loser: "A" | "B" | null;
  at: number;
  points: { A: number; B: number };
  wins: { A: number; B: number };
  chombos: { A: number; B: number };
  durationMs: number;
};

type Member = { playerId: string; reservationId: string };

interface FinishedDatabase {
  prepare(sql: string): {
    bind(...values: (string | number | Uint8Array | null)[]): {
      all(): Promise<{ results: unknown[] }>;
      first<T>(): Promise<T | null>;
      run(): Promise<unknown>;
    };
  };
}

export async function finishMatch(
  db: FinishedDatabase,
  roomId: string,
  matchId: string,
  members: { A: Member; B: Member },
  result: FinishedResult,
  mode: GameMode = "deathmatch",
): Promise<void> {
  const A = { ...members.A };
  const B = { ...members.B };
  const { kind, loser, at, durationMs } = result;
  const snapshot: FinishedResult = {
    kind,
    loser,
    at,
    points: { A: result.points.A, B: result.points.B },
    wins: { A: result.wins.A, B: result.wins.B },
    chombos: { A: result.chombos.A, B: result.chombos.B },
    durationMs,
  };
  if (
    ![roomId, matchId, A.playerId, A.reservationId, B.playerId, B.reservationId].every(
      (id) => typeof id === "string" && id.length > 0,
    ) ||
    A.playerId === B.playerId ||
    A.reservationId === B.reservationId ||
    !["surrender", "disconnect", "settled"].includes(kind) ||
    !(loser === "A" || loser === "B" || (loser === null && kind === "settled")) ||
    ![
      at,
      durationMs,
      snapshot.wins.A,
      snapshot.wins.B,
      snapshot.chombos.A,
      snapshot.chombos.B,
    ].every((value) => Number.isSafeInteger(value) && value >= 0) ||
    !["deathmatch", "east", "half"].includes(mode) ||
    ![snapshot.points.A, snapshot.points.B].every(
      (p) =>
        Number.isSafeInteger(p) &&
        p % 1000 === 0 &&
        (p >= 0 || (kind === "settled" && loser !== null && snapshot.points[loser] === p)),
    ) ||
    snapshot.points.A + snapshot.points.B !== 200_000
  )
    throw new Error("Invalid finished match");

  // 詳細と予約も戦績と同じ照合記録に含め、勝敗だけが同じ別の内容で解放しない。
  const recorded = await recordResult(db, {
    details: JSON.stringify([roomId, A.reservationId, B.reservationId, snapshot]),
    kind: "valid",
    matchId,
    score: {
      mode,
      netA: snapshot.points.A - 100_000,
      bankrupt: loser !== null && snapshot.points[loser] < 0 ? loser : null,
    },
    players: { A: A.playerId, B: B.playerId },
    winner: loser === null ? null : loser === "A" ? "B" : "A",
  });
  if (recorded === "excluded") throw new Error("Valid result was excluded");

  await db
    .prepare(
      `INSERT OR REPLACE INTO finished_notices
         (player_id, room_id, reservation_id, seat, ended_at, result)
       SELECT player_id, room_id, reservation_id, seat, ?, ? FROM seat_reservations
       WHERE room_id = ? AND (
         (seat = 'A' AND player_id = ? AND reservation_id = ?) OR
         (seat = 'B' AND player_id = ? AND reservation_id = ?)
       )`,
    )
    .bind(
      at,
      JSON.stringify(snapshot),
      roomId,
      A.playerId,
      A.reservationId,
      B.playerId,
      B.reservationId,
    )
    .run();
}

export async function finishedNotice(
  db: FinishedDatabase,
  playerId: string,
  roomId: string | null,
  now: number,
): Promise<{ roomId: string; seat: "A" | "B"; result: FinishedResult } | null> {
  const row = await db
    .prepare(
      `SELECT room_id AS roomId, seat, result FROM finished_notices
       WHERE player_id = ? AND (? IS NULL OR room_id = ?) AND ended_at > ? AND ended_at <= ?`,
    )
    .bind(playerId, roomId, roomId, now - noticeLifetimeMs, now)
    .first<{ roomId: string; seat: "A" | "B"; result: string }>();
  return (
    row && {
      roomId: row.roomId,
      seat: row.seat,
      result: JSON.parse(row.result) as FinishedResult,
    }
  );
}
