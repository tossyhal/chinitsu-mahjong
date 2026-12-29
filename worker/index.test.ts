import { describe, expect, it, vi } from "vitest";
import { nextRecoveryBatch } from "./accounts/recovery.ts";
import { purgeExpired, purgeInactiveGuests } from "./accounts/retention.ts";
import gateway from "./index";

vi.mock("./accounts/recovery.ts", () => ({ nextRecoveryBatch: vi.fn() }));
vi.mock("./accounts/retention.ts", () => ({ purgeExpired: vi.fn(), purgeInactiveGuests: vi.fn() }));

describe("gateway", () => {
  it("T22 期限切れ行の削除に失敗しても予約を照合し、次の巡回で削除を再試行する", async () => {
    const getByName = vi.fn(() => ({ fetch: async () => new Response(null, { status: 204 }) }));
    const ctx = { exports: { GameTable: { getByName } } } as unknown as ExecutionContext;
    const db = {} as D1Database;
    const run = () => gateway.scheduled({} as ScheduledController, { DB: db }, ctx);
    vi.mocked(nextRecoveryBatch)
      .mockResolvedValueOnce([{ roomId: "r", reservationId: "s", playerId: "p" }])
      .mockResolvedValueOnce([]);
    vi.mocked(purgeExpired).mockClear().mockRejectedValueOnce(Error("private"));
    await expect(run()).rejects.toThrow(/^Expired data cleanup incomplete$/);
    expect(getByName).toHaveBeenCalledExactlyOnceWith("r");
    await run();
    expect(purgeExpired).toHaveBeenCalledTimes(2);
    expect(purgeExpired).toHaveBeenLastCalledWith(db, expect.any(Number));
  });

  it("T21 公開βの自動削除は明示設定時のみ実行し、失敗時にも他の巡回を止めない", async () => {
    const db = {} as D1Database;
    const run = (mode?: string) =>
      gateway.scheduled(
        {} as ScheduledController,
        { DB: db, GUEST_RETENTION: mode },
        {} as ExecutionContext,
      );
    vi.mocked(nextRecoveryBatch).mockResolvedValue([]).mockClear();
    vi.mocked(purgeExpired).mockClear();
    vi.mocked(purgeInactiveGuests).mockClear().mockRejectedValueOnce(Error("private"));
    await run();
    await run("unknown");
    expect(purgeInactiveGuests).not.toHaveBeenCalled();
    await expect(run("beta-30d")).rejects.toThrow(/^Expired data cleanup incomplete$/);
    await run("beta-30d");
    expect(purgeInactiveGuests).toHaveBeenCalledTimes(2);
    expect(purgeInactiveGuests).toHaveBeenLastCalledWith(db, expect.any(Number));
    expect(nextRecoveryBatch).toHaveBeenCalledTimes(4);
    expect(purgeExpired).toHaveBeenCalledTimes(4);
  });

  it("T22 一部の卓が応答不能でも残りを照合し、障害の詳細を出さない", async () => {
    const batch = ["a", "b", "c"].map((id) => ({
      roomId: `room-${id}`,
      playerId: `player-${id}`,
      reservationId: `seat-${id}`,
    }));
    vi.mocked(nextRecoveryBatch).mockResolvedValueOnce(batch);
    const send = vi.fn(async (_request: Request) => new Response(null, { status: 204 }));
    send
      .mockRejectedValueOnce(Error("private"))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    const getByName = vi.fn((_id: string) => ({ fetch: send }));
    const ctx = { exports: { GameTable: { getByName } } } as unknown as ExecutionContext;
    await expect(
      gateway.scheduled({} as ScheduledController, { DB: {} as D1Database }, ctx),
    ).rejects.toThrow(/^Seat recovery incomplete$/);
    expect(getByName.mock.calls.flat()).toEqual(batch.map((r) => r.roomId));
    expect(await Promise.all(send.mock.calls.map(([request]) => request.json()))).toEqual(batch);
    for (const path of ["/recover", "/api/recover"]) {
      const response = await gateway.fetch(
        new Request(`https://game.example${path}`, { method: "POST" }),
      );
      expect(response.status).toBe(404);
    }
  });

  it("T22 D1で予約を取得できない間は卓を呼ばず、復旧後の巡回を妨げない", async () => {
    const getByName = vi.fn(() => ({ fetch: async () => new Response(null, { status: 204 }) }));
    const ctx = { exports: { GameTable: { getByName } } } as unknown as ExecutionContext;
    const run = () => gateway.scheduled({} as ScheduledController, { DB: {} as D1Database }, ctx);
    vi.mocked(nextRecoveryBatch)
      .mockRejectedValueOnce(Error("D1 unavailable"))
      .mockResolvedValueOnce([{ roomId: "r", reservationId: "s", playerId: "p" }]);
    vi.mocked(purgeExpired).mockClear();
    await expect(run()).rejects.toThrow("D1 unavailable");
    expect(purgeExpired).toHaveBeenCalledOnce();
    expect(getByName).not.toHaveBeenCalled();
    await run();
    expect(getByName).toHaveBeenCalledExactlyOnceWith("r");
  });

  it("responds to a health request", async () => {
    const response = await gateway.fetch(new Request("http://localhost/api/health"));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ status: "ok" });
  });

  it("rejects other methods on the health endpoint", async () => {
    const response = await gateway.fetch(
      new Request("http://localhost/api/health", { method: "POST" }),
    );

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET");
  });

  it("does not report unknown paths as healthy", async () => {
    const response = await gateway.fetch(new Request("http://localhost/api/unknown"));

    expect(response.status).toBe(404);
  });
});
