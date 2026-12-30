const queries = [
  {
    sql: "SELECT count() AS requests FROM events.workersInvocations WHERE timestamp >= $start AND timestamp <= $end",
    limits: [["requests", 50_000]],
  },
  {
    sql: "SELECT sum(rowsRead) AS reads, sum(rowsWritten) AS writes FROM events.d1BackendRequest WHERE timestamp >= $start AND timestamp <= $end",
    limits: [
      ["reads", 2_500_000],
      ["writes", 50_000],
    ],
  },
  {
    sql: "SELECT count() AS invocations FROM events.durableObjectsInvocations WHERE timestamp >= $start AND timestamp <= $end",
    limits: [["invocations", 50_000]],
  },
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonnegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export async function readUsage(
  analytics: AnalyticsSQLBinding,
  now: number,
): Promise<"ok" | "limit" | "unknown"> {
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isFinite(new Date(now).getTime()))
    return "unknown";
  const params = {
    start: new Date(now - (now % 86_400_000)).toISOString(),
    end: new Date(now).toISOString(),
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Error()), 10_000);
  });
  const results = await Promise.allSettled(
    queries.map(async ({ sql }) =>
      Promise.race([analytics.query({ query: sql, params }), timeout]),
    ),
  );
  if (timer !== undefined) clearTimeout(timer);
  let unknown = false;
  let limit = false;
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected") {
      unknown = true;
      continue;
    }
    try {
      const response: unknown = result.value;
      if (!isRecord(response) || !Array.isArray(response.data) || response.data.length !== 1) {
        unknown = true;
        continue;
      }
      const row: unknown = response.data[0];
      if (!isRecord(row)) {
        unknown = true;
        continue;
      }
      const stats = response.statistics;
      if (
        response.rows !== 1 ||
        !isRecord(stats) ||
        ![stats.elapsed_ms, stats.rows_read, stats.bytes_read].every(isNonnegativeNumber)
      )
        unknown = true;

      for (const [name, threshold] of queries[index].limits) {
        const value = row[name];
        if (isNonnegativeNumber(value)) {
          if (value >= threshold) limit = true;
        } else if (typeof value === "string" && /^\d+$/.test(value)) {
          if (Number(value) >= threshold) limit = true;
        } else {
          unknown = true;
        }
      }
    } catch {
      unknown = true;
    }
  }
  return limit ? "limit" : unknown ? "unknown" : "ok";
}
