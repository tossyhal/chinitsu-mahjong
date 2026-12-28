import type { Guest } from "./guests.ts";
import type { GameMode } from "./seats.ts";

type Counts = { wins: number; losses: number; draws: number; bestStreak: number };
type Summary = Counts & {
  netPoints: number;
  busts: number;
  knockouts: number;
  scoredGames: number;
};
type Statistics = Record<GameMode | "overall", Summary>;
type Row = Counts & {
  mode: GameMode | null;
  modeWins: number;
  modeLosses: number;
  modeDraws: number;
  modeBest: number;
  netPoints: number;
  busts: number;
  knockouts: number;
};

interface StatisticsDatabase {
  prepare(sql: string): {
    bind(...values: (string | number)[]): { all(): Promise<{ results: unknown[] }> };
  };
}

function empty(): Summary {
  return {
    wins: 0,
    losses: 0,
    draws: 0,
    bestStreak: 0,
    netPoints: 0,
    busts: 0,
    knockouts: 0,
    scoredGames: 0,
  };
}

/** 認証後にセッションが切り替わっても、失効済みの本人情報を返さない。 */
export async function playerStatistics(
  db: StatisticsDatabase,
  guest: Guest,
  now: number,
): Promise<Statistics | null> {
  const { results } = await db
    .prepare(
      `SELECT t.wins, t.losses, t.draws, t.best_streak AS bestStreak,
            m.mode, m.wins AS modeWins, m.losses AS modeLosses, m.draws AS modeDraws,
            m.best_streak AS modeBest, m.net_points AS netPoints, m.busts, m.knockouts
     FROM sessions s JOIN players p ON p.player_id = s.player_id
     JOIN player_stats t ON t.player_id = p.player_id
     LEFT JOIN mode_stats m ON m.player_id = p.player_id
     WHERE s.session_id = ? AND p.player_id = ? AND s.generation = ?
       AND s.generation = p.session_generation AND s.expires_at > ?`,
    )
    .bind(guest.sessionId, guest.playerId, guest.generation, now)
    .all();
  if (!results.length) return null;
  const rows = results as Row[];
  const { wins, losses, draws, bestStreak } = rows[0];
  const overall = { ...empty(), wins, losses, draws, bestStreak };
  const response: Statistics = { overall, deathmatch: empty(), east: empty(), half: empty() };
  for (const row of rows) {
    const { mode, modeWins, modeLosses, modeDraws, modeBest, netPoints, busts, knockouts } = row;
    if (mode === null) continue;
    if (mode !== "deathmatch" && mode !== "east" && mode !== "half")
      throw Error("Invalid statistics");
    const scoredGames = modeWins + modeLosses + modeDraws;
    response[mode] = {
      wins: modeWins,
      losses: modeLosses,
      draws: modeDraws,
      bestStreak: modeBest,
      netPoints,
      busts,
      knockouts,
      scoredGames,
    };
    overall.scoredGames += scoredGames;
    overall.netPoints += netPoints;
    overall.busts += busts;
    overall.knockouts += knockouts;
  }
  return response;
}
