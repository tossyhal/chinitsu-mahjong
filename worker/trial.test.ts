import { afterEach, expect, it, vi } from "vitest";
import { rollTrialBudget } from "./accounts/trial-budget.ts";
import gateway from "./index.ts";
import { allowsTrial } from "./trial-access.ts";
import trial from "./trial.ts";

vi.mock("./table/room.ts", () => ({ GameTable: class {} }));
vi.mock("./trial-access.ts", () => ({ allowsTrial: vi.fn() }));
vi.mock("./accounts/trial-budget.ts", () => ({ rollTrialBudget: vi.fn() }));
vi.mock("./index.ts", () => ({ default: { scheduled: vi.fn(), fetch: vi.fn() } }));

const settings = {
  CHINITSU_TRIAL: "players",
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
      const res = await trial.fetch(request(path), { ...env, CHINITSU_TRIAL: mode }, ctx);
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

it("日次予算更新と席・期限の巡回は一方の失敗で他方を止めない", async () => {
  vi.mocked(gateway.scheduled).mockRejectedValueOnce(Error("private"));
  const run = () => trial.scheduled({} as ScheduledController, env, ctx);
  await expect(run()).rejects.toThrow(/^Trial maintenance incomplete$/);
  vi.mocked(rollTrialBudget).mockRejectedValueOnce(Error("private"));
  await expect(run()).rejects.toThrow(/^Trial maintenance incomplete$/);
  expect(gateway.scheduled).toHaveBeenCalledTimes(2);
  expect(rollTrialBudget).toHaveBeenCalledTimes(2);
});

it("試遊ではHTMLや静的資産も先にWorkerで認証し、プレビューには配信しない", async () => {
  for (const mode of ["closed", "players"]) {
    expect(await config({ CHINITSU_TRIAL: mode })).toMatchObject({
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
