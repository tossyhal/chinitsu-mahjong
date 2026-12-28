export type MatchResult =
  | { kind: "invalid"; matchId: string }
  | {
      kind: "valid";
      matchId: string;
      players: Readonly<Record<"A" | "B", string>>;
      winner: "A" | "B" | null;
      details?: string;
    };

interface ResultDatabase {
  prepare(sql: string): {
    bind(...values: (string | Uint8Array | null)[]): {
      all(): Promise<{ results: unknown[] }>;
    };
  };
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
  const payload = new TextEncoder().encode(JSON.stringify(fields));
  const fingerprint = new Uint8Array(await crypto.subtle.digest("SHA-256", payload));

  // 同じ内容だけを読み飛ばす。対戦IDだけが同じなら主キー制約で拒否する。
  const { results } = await db
    .prepare(
      `INSERT INTO match_results (match_id, fingerprint, player_a, player_b, winner)
       SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (
         SELECT 1 FROM result_receipts WHERE match_id = ? AND fingerprint = ?
       ) RETURNING match_id`,
    )
    .bind(matchId, fingerprint, A, B, winnerId, matchId, fingerprint)
    .all();
  return results.length === 0 ? "duplicate" : "recorded";
}
