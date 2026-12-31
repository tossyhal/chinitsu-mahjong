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

function isRetryable(error: unknown): boolean {
  try {
    return (
      ((typeof error === "object" && error !== null) || typeof error === "function") &&
      (error as { retryable?: unknown }).retryable === true
    );
  } catch {
    return false;
  }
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
  const timeoutMs = 10_000;
  const retryDelayMs = 100;
  const deadline = performance.now() + timeoutMs;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(Error());
    }, timeoutMs);
  });
  const results = await Promise.allSettled(
    queries.map(async ({ sql }) => {
      const query = async () => {
        let response: unknown;
        try {
          response = await analytics.query({ query: sql, params });
        } catch (error) {
          if (expired || performance.now() + retryDelayMs >= deadline || !isRetryable(error))
            throw error;
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
          // A delayed timer must not start a query after the shared deadline.
          if (expired || performance.now() >= deadline) throw error;
          response = await analytics.query({ query: sql, params });
        }
        return { response, expired: performance.now() >= deadline };
      };
      return Promise.race([query(), timeout]);
    }),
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
      if (result.value.expired) unknown = true;
      const response = result.value.response;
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
