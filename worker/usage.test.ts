import { describe, expect, it, vi } from "vitest";
import { readUsage } from "./usage.ts";

type Dataset = "workers" | "d1" | "objects";

const now = Date.parse("2030-01-02T12:34:56.789Z");
const rows: Record<Dataset, Record<string, unknown>> = {
  workers: { requests: 0 },
  d1: { reads: 0, writes: 0 },
  objects: { invocations: 0 },
};

function result(data: Record<string, unknown>) {
  return { data: [data], rows: 1, statistics: { elapsed_ms: 1, rows_read: 1, bytes_read: 1 } };
}

function setup(overrides: Partial<Record<Dataset, unknown>> = {}) {
  const values: Record<Dataset, unknown> = {
    workers: result(rows.workers),
    d1: result(rows.d1),
    objects: result(rows.objects),
    ...overrides,
  };
  const query = vi.fn(async ({ query }: AnalyticsSQLQuery): Promise<unknown> => {
    let dataset: Dataset;
    if (query.includes("events.workersInvocations")) dataset = "workers";
    else if (query.includes("events.d1BackendRequest")) dataset = "d1";
    else if (query.includes("events.durableObjectsInvocations")) dataset = "objects";
    else throw Error("Unexpected query");
    const value = values[dataset];
    if (value instanceof Error) throw value;
    return value;
  });
  return { analytics: { query } as unknown as AnalyticsSQLBinding, query, values };
}

const metrics = [
  ["workers", "requests", 50_000],
  ["d1", "reads", 2_500_000],
  ["d1", "writes", 50_000],
  ["objects", "invocations", 50_000],
] as const;

describe("readUsage", () => {
  it("全項目が警戒値未満なら正常とする", async () => {
    const { analytics } = setup();
    await expect(readUsage(analytics, now)).resolves.toBe("ok");
  });

  it("アカウント全体に対する固定SQLだけを同じUTC区間で発行する", async () => {
    const { analytics, query } = setup();
    await expect(readUsage(analytics, now)).resolves.toBe("ok");
    const params = { start: "2030-01-02T00:00:00.000Z", end: "2030-01-02T12:34:56.789Z" };
    expect(query.mock.calls.map(([request]) => request)).toEqual([
      {
        query:
          "SELECT count() AS requests FROM events.workersInvocations WHERE timestamp >= $start AND timestamp <= $end",
        params,
      },
      {
        query:
          "SELECT sum(rowsRead) AS reads, sum(rowsWritten) AS writes FROM events.d1BackendRequest WHERE timestamp >= $start AND timestamp <= $end",
        params,
      },
      {
        query:
          "SELECT count() AS invocations FROM events.durableObjectsInvocations WHERE timestamp >= $start AND timestamp <= $end",
        params,
      },
    ]);
  });

  it("照会の完了を待たずに3件とも開始する", async () => {
    const resolvers: ((value: unknown) => void)[] = [];
    const query = vi.fn(
      (_request: AnalyticsSQLQuery) => new Promise<unknown>((resolve) => resolvers.push(resolve)),
    );
    const pending = readUsage({ query } as unknown as AnalyticsSQLBinding, now);
    expect(query).toHaveBeenCalledTimes(3);
    expect(resolvers).toHaveLength(3);
    resolvers[2](result(rows.objects));
    resolvers[0](result(rows.workers));
    resolvers[1](result(rows.d1));
    await expect(pending).resolves.toBe("ok");
  });

  it("一部の応答が途絶えても判定を終え、他の照会の警告を優先する", async () => {
    vi.useFakeTimers();
    try {
      for (const requests of [0, 50_000]) {
        const { analytics } = setup({
          workers: result({ requests }),
          d1: new Promise(() => {}),
        });
        const pending = readUsage(analytics, now);
        await vi.advanceTimersByTimeAsync(10_000);
        await expect(pending).resolves.toBe(requests === 0 ? "unknown" : "limit");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["2030-01-01T23:59:59.999Z", "2030-01-01T00:00:00.000Z"],
    ["2030-01-02T00:00:00.000Z", "2030-01-02T00:00:00.000Z"],
    ["2030-01-02T00:00:00.001Z", "2030-01-02T00:00:00.000Z"],
  ])("%s のUTC当日分だけを照会する", async (end, start) => {
    const { analytics, query } = setup();
    await expect(readUsage(analytics, Date.parse(end))).resolves.toBe("ok");
    for (const [request] of query.mock.calls) expect(request.params).toEqual({ start, end });
  });

  it.each(metrics)(
    "%s %s の警戒値を数値にも数字列にも適用する",
    async (dataset, field, threshold) => {
      for (const value of [threshold - 1, String(threshold - 1)]) {
        const { analytics } = setup({ [dataset]: result({ ...rows[dataset], [field]: value }) });
        await expect(readUsage(analytics, now)).resolves.toBe("ok");
      }
      for (const value of [threshold, String(threshold), threshold + 1, String(threshold + 1)]) {
        const { analytics } = setup({ [dataset]: result({ ...rows[dataset], [field]: value }) });
        await expect(readUsage(analytics, now)).resolves.toBe("limit");
      }
    },
  );

  it("非負の有限数と数字列を受け付け、大きな件数も警告する", async () => {
    for (const value of [0, 0.5, "0", "00001"]) {
      const { analytics } = setup({ workers: result({ requests: value }) });
      await expect(readUsage(analytics, now)).resolves.toBe("ok");
    }
    for (const value of [Number.MAX_SAFE_INTEGER + 1, "9007199254740993", "9".repeat(310)]) {
      const { analytics } = setup({ workers: result({ requests: value }) });
      await expect(readUsage(analytics, now)).resolves.toBe("limit");
    }
  });

  it.each([
    ["Workers", { workers: result({ requests: 50_000 }), d1: Error("private") }],
    ["D1 reads", { workers: Error("private"), d1: result({ reads: 2_500_000, writes: null }) }],
    ["D1 writes", { workers: Error("private"), d1: result({ reads: null, writes: 50_000 }) }],
    ["DO", { workers: Error("private"), objects: result({ invocations: 50_000 }) }],
  ])("%s の警告は他の項目や照会に異常があっても維持する", async (_label, overrides) => {
    const { analytics, query } = setup(overrides);
    await expect(readUsage(analytics, now)).resolves.toBe("limit");
    expect(query).toHaveBeenCalledTimes(3);
  });

  it("同期例外でも他の照会を続行する", async () => {
    const query = vi.fn(({ query }: AnalyticsSQLQuery) => {
      if (query.includes("events.workersInvocations")) throw Error("private error");
      if (query.includes("events.d1BackendRequest")) return Promise.resolve(result(rows.d1));
      return Promise.resolve(result({ invocations: 50_000 }));
    });
    await expect(readUsage({ query } as unknown as AnalyticsSQLBinding, now)).resolves.toBe(
      "limit",
    );
    expect(query).toHaveBeenCalledTimes(3);
  });

  it("不正な値や項目の欠落を正常とみなさない", async () => {
    const invalid = [
      undefined,
      null,
      false,
      true,
      -1,
      NaN,
      Infinity,
      -Infinity,
      "",
      " ",
      " 1",
      "1 ",
      "1.0",
      "-1",
      "+1",
      "1e3",
      "0x10",
      "１",
      [],
      {},
    ];
    for (const [dataset, field] of metrics) {
      for (const value of invalid) {
        const { analytics } = setup({ [dataset]: result({ ...rows[dataset], [field]: value }) });
        await expect(readUsage(analytics, now)).resolves.toBe("unknown");
      }
      const withoutField = { ...rows[dataset] };
      delete withoutField[field];
      const { analytics } = setup({ [dataset]: result(withoutField) });
      await expect(readUsage(analytics, now)).resolves.toBe("unknown");
    }
  });

  it("応答形式の異常や照会の失敗を検知する", async () => {
    const malformed = [
      Error("private query error"),
      null,
      [],
      {},
      { data: null },
      { data: [] },
      { data: [{ requests: 0 }, { requests: 0 }] },
      { ...result(rows.workers), data: [null] },
      { ...result(rows.workers), data: [[]] },
      { ...result(rows.workers), rows: 0 },
      { ...result(rows.workers), rows: "1" },
      { ...result(rows.workers), statistics: null },
      { ...result(rows.workers), statistics: {} },
      { ...result(rows.workers), statistics: { elapsed_ms: -1, rows_read: 0, bytes_read: 0 } },
    ];
    for (const response of malformed) {
      const { analytics, query } = setup({ workers: response });
      await expect(readUsage(analytics, now)).resolves.toBe("unknown");
      expect(query).toHaveBeenCalledTimes(3);
    }
  });

  it("応答の付随情報が不正でも有効な警告を残す", async () => {
    const { analytics } = setup({
      workers: { data: [{ requests: 50_000 }], rows: 0, statistics: null },
    });
    await expect(readUsage(analytics, now)).resolves.toBe("limit");
  });

  it("日替わり後は前日と独立に判定する（停止状態はDBで保持）", async () => {
    const { analytics, values, query } = setup({ workers: result({ requests: 50_000 }) });
    await expect(readUsage(analytics, Date.parse("2030-01-01T23:59:59.999Z"))).resolves.toBe(
      "limit",
    );
    values.workers = result({ requests: 0 });
    await expect(readUsage(analytics, Date.parse("2030-01-02T00:00:00.000Z"))).resolves.toBe("ok");
    expect(query.mock.calls[3][0].params).toEqual({
      start: "2030-01-02T00:00:00.000Z",
      end: "2030-01-02T00:00:00.000Z",
    });
  });

  it("不正な時刻では照会しない", async () => {
    for (const value of [NaN, Infinity, -Infinity, 8_640_000_000_000_001]) {
      const { analytics, query } = setup();
      await expect(readUsage(analytics, value)).resolves.toBe("unknown");
      expect(query).not.toHaveBeenCalled();
    }
  });

  it("応答内容や例外の詳細をログに残さない", async () => {
    const logs = (["log", "warn", "error", "info", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    );
    try {
      const { analytics } = setup({
        workers: Error("private analytics error"),
        d1: result({ reads: "private response data", writes: 0 }),
      });
      await expect(readUsage(analytics, now)).resolves.toBe("unknown");
      for (const log of logs) expect(log).not.toHaveBeenCalled();
    } finally {
      for (const log of logs) log.mockRestore();
    }
  });
});
