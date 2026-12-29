import { afterEach, expect, it, vi } from "vitest";
import { limitApi, verifyGuest } from "./abuse.ts";
import { recordUsage, rollTrialBudget } from "./accounts/trial-budget.ts";
import gateway from "./index.ts";
import { allowsTrial } from "./trial-access.ts";
import trial from "./trial.ts";

vi.mock("./table/room.ts", () => ({ GameTable: class {} }));
vi.mock("./abuse.ts", () => ({ limitApi: vi.fn(), verifyGuest: vi.fn() }));
vi.mock("./trial-access.ts", () => ({ allowsTrial: vi.fn() }));
vi.mock("./accounts/trial-budget.ts", () => ({ rollTrialBudget: vi.fn(), recordUsage: vi.fn() }));
vi.mock("./index.ts", () => ({ default: { scheduled: vi.fn(), fetch: vi.fn() } }));

const settings = {
  CHINITSU_TRIAL: "players" as const,
  TRIAL_DB_ID: "11111111-1111-4111-8111-111111111111",
  TRIAL_HOST: "chinitsu-mahjong-trial.example.workers.dev",
  TEAM_DOMAIN: "https://example.cloudflareaccess.com",
  POLICY_AUD: "a".repeat(64),
};

async function config(overrides: Record<string, string | undefined> = {}) {
  vi.resetModules();
  for (const [key, value] of Object.entries({ ...settings, ...overrides })) vi.stubEnv(key, value);
  return (await import("../cloudflare.config.ts")).default.worker;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

const asset = vi.fn(async () => new Response("static"));
const env = { ...settings, ASSETS: { fetch: asset } as unknown as Fetcher, DB: {} as D1Database };
const ctx = {} as ExecutionContext;
const paths = ["/", "/assets/app.js", "/api/health", "/api/session", "/api/socket"];
const request = (path: string) =>
  new Request(`https://${settings.TRIAL_HOST}${path}`, {
    method: path === "/api/session" ? "POST" : "GET",
    headers: path === "/api/socket" ? { Upgrade: "websocket" } : {},
  });

it("閉鎖時や認証失敗時にはどの経路でもゲーム・資産に届かない", async () => {
  for (const mode of ["closed", "", "players"]) {
    vi.mocked(allowsTrial).mockResolvedValue(mode !== "players");
    for (const path of paths) {
      const res = await trial.fetch(
        request(path),
        { ...env, CHINITSU_TRIAL: mode } as Parameters<typeof trial.fetch>[1],
        ctx,
      );
      expect(res.status).toBe(403);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
  }
  expect(allowsTrial).toHaveBeenCalledTimes(paths.length);
  expect(gateway.fetch).not.toHaveBeenCalled();
  expect(asset).not.toHaveBeenCalled();
});

it("認証済みならAPIとWebSocketだけをゲームへ渡し、静的資産は読み取り専用にする", async () => {
  vi.mocked(allowsTrial).mockResolvedValue(true);
  vi.mocked(gateway.fetch).mockImplementation(() => new Response("game"));
  for (const path of paths) {
    const req = request(path);
    const res = await trial.fetch(req, env, ctx);
    expect(await res.text()).toBe(path.startsWith("/api/") ? "game" : "static");
    if (path.startsWith("/api/")) expect(gateway.fetch).toHaveBeenLastCalledWith(req, env, ctx);
  }
  const post = new Request(request("/"), { method: "POST" });
  expect((await trial.fetch(post, env, ctx)).status).toBe(405);
  expect(asset).toHaveBeenCalledTimes(2);
});

const guarded = {
  ...env,
  CHINITSU_TRIAL: "guarded" as const,
  API_LIMIT: { limit: vi.fn() },
  GUEST_LIMIT: { limit: vi.fn() },
  TURNSTILE_SECRET: "synthetic",
  USAGE_SQL: { query: vi.fn() },
};

it("保護機能の実地検査でもAccessが必須で、APIとWebSocketはDBより先に流量を検査する", async () => {
  vi.mocked(allowsTrial).mockResolvedValue(false);
  for (const path of paths)
    expect((await trial.fetch(request(path), guarded, ctx)).status).toBe(403);
  expect(asset).not.toHaveBeenCalled();
  expect(limitApi).not.toHaveBeenCalled();
  vi.mocked(allowsTrial).mockResolvedValue(true);
  vi.mocked(limitApi).mockResolvedValue(new Response(null, { status: 429 }));
  for (const path of paths) {
    const response = await trial.fetch(request(path), guarded, ctx);
    expect(response.status).toBe(path.startsWith("/api/") ? 429 : 200);
  }
  expect(limitApi).toHaveBeenCalledTimes(3);
  expect(gateway.fetch).not.toHaveBeenCalled();
  const blocked = new Response(null, { status: 429 });
  vi.mocked(gateway.fetch).mockReturnValue(new Response());
  vi.mocked(limitApi).mockImplementation(async (_, __, recovery) => (recovery ? null : blocked));
  for (const path of ["/api/session", "/api/room", "/api/socket", "/api/statistics"]) {
    const req = request(path);
    req.headers.set("Cookie", "__Host-guest=synthetic");
    const res = await trial.fetch(req, guarded, ctx);
    if (path === "/api/statistics") expect(res.status).toBe(429);
    else
      expect(gateway.fetch).toHaveBeenLastCalledWith(
        req,
        { DB: env.DB, recoveryOnly: blocked },
        ctx,
      );
  }
  expect(gateway.fetch).toHaveBeenCalledTimes(3);
  vi.mocked(limitApi).mockResolvedValue(null);
  const req = request("/api/session");
  vi.mocked(gateway.fetch).mockImplementation(async (_, bindings) => {
    expect(bindings?.DB).toBe(env.DB);
    expect(bindings).not.toHaveProperty("TURNSTILE_SECRET");
    expect(bindings).not.toHaveProperty("USAGE_SQL");
    return (await bindings?.verifyRegistration?.()) ?? new Response();
  });
  vi.mocked(verifyGuest).mockResolvedValue(new Response(null, { status: 403 }));
  expect((await trial.fetch(req, guarded, ctx)).status).toBe(403);
  expect(verifyGuest).toHaveBeenCalledWith(req, guarded);
  expect(guarded.USAGE_SQL.query).not.toHaveBeenCalled();
});

it.each(["ok", "limit"])("巡回で判定した %s を保存する", async (status) => {
  guarded.USAGE_SQL.query.mockResolvedValue({
    rows: 1,
    data: [{ requests: status === "ok" ? 1 : 50_000, reads: 0, writes: 0, invocations: 0 }],
    statistics: { elapsed_ms: 1, rows_read: 1, bytes_read: 1 },
  });
  await trial.scheduled({} as ScheduledController, guarded, ctx);
  expect(recordUsage).toHaveBeenCalledWith(env.DB, expect.any(Number), status);
});

it("監視の照会と保存に失敗しても、予算更新と席の巡回は実行する", async () => {
  guarded.USAGE_SQL.query.mockRejectedValue(Error("private"));
  const run = () => trial.scheduled({} as ScheduledController, guarded, ctx);
  await expect(run()).rejects.toThrow(/^Trial maintenance incomplete$/);
  expect(recordUsage).toHaveBeenCalledWith(env.DB, expect.any(Number), "unknown");
  vi.mocked(recordUsage).mockRejectedValueOnce(Error("private"));
  await expect(run()).rejects.toThrow(/^Trial maintenance incomplete$/);
  expect(gateway.scheduled).toHaveBeenCalledTimes(2);
  expect(rollTrialBudget).toHaveBeenCalledTimes(2);
});

it("日次予算更新と席・期限の巡回は一方の失敗で他方を止めない", async () => {
  vi.mocked(gateway.scheduled).mockRejectedValueOnce(Error("private"));
  const run = () => trial.scheduled({} as ScheduledController, env, ctx);
  await expect(run()).rejects.toThrow(/^Trial maintenance incomplete$/);
  vi.mocked(rollTrialBudget).mockRejectedValueOnce(Error("private"));
  await expect(run()).rejects.toThrow(/^Trial maintenance incomplete$/);
  expect(gateway.scheduled).toHaveBeenCalledTimes(2);
  expect(rollTrialBudget).toHaveBeenCalledTimes(2);
  expect(recordUsage).not.toHaveBeenCalled();
});

it("試遊ではHTMLや静的資産も先にWorkerで認証し、プレビューには配信しない", async () => {
  for (const mode of ["closed", "players"]) {
    const worker = await config({ CHINITSU_TRIAL: mode });
    expect(worker.env).not.toHaveProperty("USAGE_SQL");
    expect(worker).toMatchObject({
      name: "chinitsu-mahjong-trial",
      entrypoint: "./worker/trial.ts",
      workersDev: true,
      previewUrls: false,
      observability: { enabled: false },
      triggers: [{ type: "scheduled", schedule: "*/5 * * * *" }],
      assets: { runWorkerFirst: true },
      env: {
        ASSETS: { type: "assets" },
        DB: { id: settings.TRIAL_DB_ID },
        CHINITSU_TRIAL: { value: mode },
      },
    });
  }
});

it("保護機能の実地検査では秘密鍵をバインドし、APIと登録を別々に制限する", async () => {
  const mode = { CHINITSU_TRIAL: "guarded" };
  for (const key of [undefined, "", "1x00000000000000000000AA", "bad key"])
    await expect(config({ ...mode, VITE_TURNSTILE_SITE_KEY: key })).rejects.toThrow();
  const worker = await config({ ...mode, VITE_TURNSTILE_SITE_KEY: "0x4AAAAAAAAAAAAAAAAAAAAA" });
  expect(worker).toMatchObject({
    assets: { runWorkerFirst: true },
    previewUrls: false,
    env: {
      TURNSTILE_SECRET: { type: "secret" },
      USAGE_SQL: { type: "analytics-sql" },
      API_LIMIT: { type: "rate-limit", simple: { limit: 180, period: 60 } },
      GUEST_LIMIT: { type: "rate-limit", simple: { limit: 5, period: 60 } },
      CHINITSU_TRIAL: { value: "guarded" },
    },
  });
});

it("試遊の不完全な設定をローカル用に読み替えない", async () => {
  for (const key of Object.keys(settings)) await expect(config({ [key]: "" })).rejects.toThrow();
  await expect(config({ TRIAL_DB_ID: "00000000-0000-4000-8000-000000000001" })).rejects.toThrow();
  await expect(config({ CHINITSU_TRIAL: "public" })).rejects.toThrow();
  expect(await config({ CHINITSU_TRIAL: undefined })).toMatchObject({
    name: "chinitsu-mahjong",
    entrypoint: "./worker/entry.ts",
    workersDev: false,
    previewUrls: false,
    assets: { runWorkerFirst: ["/api/*"] },
  });
});
