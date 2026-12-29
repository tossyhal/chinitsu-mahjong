import type { GameMode } from "./seats.ts";

export type MatchResult =
  | { kind: "invalid"; matchId: string }
  | {
      kind: "valid";
      matchId: string;
      players: Readonly<Record<"A" | "B", string>>;
      winner: "A" | "B" | null;
      details?: string;
      score?: { mode: GameMode; netA: number; bankrupt: "A" | "B" | null };
    };

interface ResultDatabase {
  prepare(sql: string): {
    bind(...values: (string | number | Uint8Array | null)[]): {
      all(): Promise<{ results: unknown[] }>;
    };
  };
}

async function fingerprint(fields: readonly unknown[]) {
  const payload = new TextEncoder().encode(JSON.stringify(fields));
  return new Uint8Array(await crypto.subtle.digest("SHA-256", payload));
}

export async function recordResult(
  db: ResultDatabase,
  result: MatchResult,
): Promise<"recorded" | "duplicate" | "excluded"> {
  if (result.kind === "invalid") return "excluded";

  const { matchId, players, winner } = result;
  const { A, B } = players;
  const winnerId = winner === null ? null : players[winner];
  const fields = [matchId, A, B, winner];
  if (result.details !== undefined) fields.push(result.details);
  if (!result.score) {
    const hash = await fingerprint(fields);
    const { results } = await db
      .prepare(
        `INSERT INTO match_results (match_id, fingerprint, player_a, player_b, winner)
       SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (
         SELECT 1 FROM result_receipts WHERE match_id = ? AND fingerprint = ?
       ) RETURNING match_id`,
      )
      .bind(matchId, hash, A, B, winnerId, matchId, hash)
      .all();
    return results.length === 0 ? "duplicate" : "recorded";
  }

  const { mode, netA, bankrupt } = result.score;
  const bankruptId = bankrupt === null ? null : players[bankrupt];
  // 旧版で反映済みの詳細付き結果は照合だけ行い、再送で形式別に加算しない。
  const [hash, legacy] = await Promise.all([
    fingerprint([...fields, mode, netA, bankrupt]),
    result.details === undefined ? null : fingerprint(fields),
  ]);
  const { results } = await db
    .prepare(
      `INSERT INTO match_results_scored (match_id, fingerprint, player_a, player_b, winner, mode, net_a, bankrupt)
     SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (
       SELECT 1 FROM result_receipts WHERE match_id = ? AND fingerprint IN (?, ?)
     ) RETURNING match_id`,
    )
    .bind(matchId, hash, A, B, winnerId, mode, netA, bankruptId, matchId, hash, legacy)
    .all();
  return results.length === 0 ? "duplicate" : "recorded";
}
