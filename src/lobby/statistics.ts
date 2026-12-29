export type StatisticsRecord = {
  wins: number;
  losses: number;
  draws: number;
  bestStreak: number;
  netPoints: number;
  busts: number;
  knockouts: number;
  scoredGames: number;
};

export type Statistics = {
  overall: StatisticsRecord;
  deathmatch: StatisticsRecord;
  east: StatisticsRecord;
  half: StatisticsRecord;
};

export type StatisticsState =
  | { status: "closed" }
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; data: Statistics };

export function summarize(record: StatisticsRecord) {
  const games = record.wins + record.losses + record.draws;
  return {
    games,
    winRate: games === 0 ? null : (record.wins / games) * 100,
    averagePoints: record.scoredGames === 0 ? null : record.netPoints / record.scoredGames,
  };
}

function isRecord(value: unknown): value is StatisticsRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const counts = ["wins", "losses", "draws", "bestStreak", "busts", "knockouts", "scoredGames"];
  if (!counts.every((key) => Number.isSafeInteger(row[key]) && (row[key] as number) >= 0))
    return false;
  if (!Number.isSafeInteger(row.netPoints)) return false;
  const record = value as StatisticsRecord;
  const games = record.wins + record.losses + record.draws;
  return (
    Number.isSafeInteger(games) &&
    record.scoredGames <= games &&
    record.bestStreak <= record.wins &&
    record.busts <= record.scoredGames &&
    record.knockouts <= record.scoredGames &&
    (record.scoredGames > 0 || record.netPoints === 0)
  );
}

export function isStatistics(value: unknown): value is Statistics {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const data = value as Record<string, unknown>;
  if (
    !isRecord(data.overall) ||
    !isRecord(data.deathmatch) ||
    !isRecord(data.east) ||
    !isRecord(data.half)
  )
    return false;
  const modes = [data.deathmatch, data.east, data.half];
  return (
    modes.every((row) => row.scoredGames === summarize(row).games) &&
    modes.reduce((sum, row) => sum + row.scoredGames, 0) === data.overall.scoredGames
  );
}
