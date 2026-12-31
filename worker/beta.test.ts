import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { migrate, sqlite } from "../tests/account-fixtures.ts";
import { purgeExpired, purgeInactiveGuests } from "./accounts/retention.ts";
import { nextRecoveryBatch } from "./accounts/recovery.ts";
import { recordUsage, rollTrialBudget } from "./accounts/trial-budget.ts";
import beta from "./beta.ts";
import { allowsTrial } from "./trial-access.ts";
import trial from "./trial.ts";

vi.mock("./table/room.ts", () => ({ GameTable: class {}, InactiveTable: class {} }));
vi.mock("./trial-access.ts", async (original) => ({
  ...(await original<typeof import("./trial-access.ts")>()),
  allowsTrial: vi.fn(),
}));
vi.mock("./accounts/recovery.ts", () => ({ nextRecoveryBatch: vi.fn() }));
vi.mock("./accounts/retention.ts", () => ({ purgeInactiveGuests: vi.fn(), purgeExpired: vi.fn() }));
vi.mock("./accounts/trial-budget.ts", () => ({ recordUsage: vi.fn(), rollTrialBudget: vi.fn() }));

const settings = {
  TRIAL_DB_ID: "11111111-1111-4111-8111-111111111111",
  BETA_DB_ID: "22222222-2222-4222-8222-222222222222",
  TRIAL_HOST: "chinitsu-mahjong-trial.example.workers.dev",
  CHINITSU_BETA: "public",
  VITE_TURNSTILE_SITE_KEY: "0x4AAAAAAAAAAAAAAAAAAAAA",
};

async function config(overrides: Record<string, string | undefined> = {}) {
  vi.resetModules();
  vi.unstubAllEnvs();
  for (const [key, value] of Object.entries({ ...settings, ...overrides })) vi.stubEnv(key, value);
  return (await import("../cloudflare.config.ts")).default.worker;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

it("公開βだけを明示し、別DBと専用卓を選んでも試遊卓を消さない", async () => {
  const worker = await config();
  expect(worker).toMatchObject({
    name: "chinitsu-mahjong-trial",
    workersDev: true,
    previewUrls: false,
    entrypoint: "./worker/beta.ts",
    exports: { GameTable: { storage: "sqlite" }, BetaTable: { storage: "sqlite" } },
    assets: { runWorkerFirst: true },
    observability: { enabled: false },
    triggers: [{ type: "scheduled", schedule: "*/5 * * * *" }],
    env: {
      CHINITSU_BETA: { value: "public" },
      DB: { id: settings.BETA_DB_ID },
      API_LIMIT: { simple: { limit: 180, period: 60 } },
      GUEST_LIMIT: { simple: { limit: 5, period: 60 } },
      TURNSTILE_SECRET: { type: "secret" },
      USAGE_SQL: { type: "analytics-sql" },
    },
  });
  for (const key of ["TEAM_DOMAIN", "POLICY_AUD", "GUEST_RETENTION", "CHINITSU_TRIAL"])
    expect(worker.env).not.toHaveProperty(key);
});

const access = { TEAM_DOMAIN: "https://example.cloudflareaccess.com", POLICY_AUD: "a".repeat(64) };

it("試遊との混在、設定欠け、削除の誤指定を拒否する", async () => {
  for (const key of Object.keys(settings)) await expect(config({ [key]: "" })).rejects.toThrow();
  for (const overrides of [
    { CHINITSU_BETA: "players" },
    { CHINITSU_BETA: "restricted" },
    { CHINITSU_TRIAL: "guarded", ...access },
    { BETA_DB_ID: settings.TRIAL_DB_ID },
    { BETA_DB_ID: "00000000-0000-4000-8000-000000000001" },
    { GUEST_RETENTION: "on" },
    { GUEST_RETENTION: "beta-30d", CHINITSU_BETA: undefined, CHINITSU_TRIAL: "guarded", ...access },
  ])
    await expect(config(overrides)).rejects.toThrow();
  const limited = await config({
    ...access,
    CHINITSU_BETA: "restricted",
    GUEST_RETENTION: "beta-30d",
  });
  expect(limited.env).toMatchObject({
    TEAM_DOMAIN: { value: access.TEAM_DOMAIN },
    POLICY_AUD: { value: access.POLICY_AUD },
    GUEST_RETENTION: { value: "beta-30d" },
  });
  const rollback = await config({ ...access, CHINITSU_BETA: undefined, CHINITSU_TRIAL: "guarded" });
  expect(rollback.exports).toEqual(limited.exports);
  expect(rollback.env.DB.id).toBe(settings.TRIAL_DB_ID);
});

const origin = `https://${settings.TRIAL_HOST}`;
function request(path: string, cookie = "", body?: object) {
  return new Request(origin + path, {
    method: body ? "POST" : "GET",
    headers: {
      Origin: origin,
      Cookie: cookie,
      "CF-Connecting-IP": "192.0.2.1",
      "X-Chinitsu": "1",
      "Content-Type": "application/json",
      ...(path.endsWith("/socket") && { Upgrade: "websocket" }),
    },
    body: JSON.stringify(body),
  });
}

function fixture() {
  const first = vi.fn(async () => ({ id: 1 }) as { id: number } | null);
  const find = vi.fn(async () => null);
  const insert = vi.fn();
  const prepare = vi.fn((sql: string) => {
    if (
      sql ===
      "SELECT b.id FROM beta_release b JOIN beta_receipt_release r ON r.id = b.id WHERE b.id = 1"
    )
      return { first };
    if (sql.includes("FROM sessions")) return { bind: () => ({ first: find }) };
    if (sql.includes("INSERT INTO new_guests")) return { bind: () => ({ run: insert }) };
    throw Error("Unexpected DB access");
  });
  const getByName = vi.fn(() => ({ fetch: async () => new Response() }));
  const trialTable = vi.fn();
  const ctx = {
    exports: { BetaTable: { getByName }, GameTable: { getByName: trialTable } },
  } as unknown as ExecutionContext;
  const env = {
    CHINITSU_BETA: "public" as const,
    TRIAL_HOST: settings.TRIAL_HOST,
    DB: { prepare } as unknown as D1Database,
    ASSETS: { fetch: async () => new Response("asset") } as unknown as Fetcher,
    TURNSTILE_SECRET: "synthetic",
    API_LIMIT: { limit: vi.fn(async () => ({ success: true })) },
    GUEST_LIMIT: { limit: vi.fn(async () => ({ success: true })) },
    USAGE_SQL: {
      query: vi.fn().mockResolvedValue({
        rows: 1,
        data: [{ requests: 1, reads: 1, writes: 1, invocations: 1 }],
        statistics: { elapsed_ms: 1, rows_read: 1, bytes_read: 1 },
      }),
    },
  };
  return { env, ctx, first, find, insert, prepare, getByName, trialTable };
}

it("同じHTTPSホストで公開だけがメール認証なし。限定は全経路でJWT必須", async () => {
  const { env, ctx, prepare } = fixture();
  const limited = { ...env, ...access, CHINITSU_BETA: "restricted" as const };
  vi.mocked(allowsTrial).mockResolvedValue(false);
  for (const path of [
    "/",
    "/guest-check",
    "/api/beta/health",
    "/api/beta/socket",
    "/api/beta/session",
  ])
    expect((await beta.fetch(request(path), limited, ctx)).status).toBe(403);
  for (const url of [origin.replace("https:", "http:"), `${origin}.other.test`, `${origin}:8080`])
    expect((await beta.fetch(new Request(url), env, ctx)).status).toBe(403);
  for (const path of ["/api/session", "/api/socket", "/api/beta/passkey", "/api/beta/recover"])
    expect((await beta.fetch(request(path), env, ctx)).status).toBe(404);
  expect(prepare).not.toHaveBeenCalled();
  const res = await beta.fetch(request("/"), env, ctx);
  expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(
    (await beta.fetch(request("/guest-check.html"), env, ctx)).headers.get("X-Frame-Options"),
  ).toBe("SAMEORIGIN");
  expect((await beta.fetch(request("/api/beta/health"), env, ctx)).status).toBe(200);
  vi.mocked(allowsTrial).mockResolvedValue(true);
  expect((await beta.fetch(request("/api/beta/health"), limited, ctx)).status).toBe(200);
  const guarded = { ...env, ...access, CHINITSU_TRIAL: "guarded" as const };
  expect((await trial.fetch(request("/api/beta/session"), guarded, ctx)).status).toBe(404);
});

const session = "/api/beta/session";
const old = `__Host-guest=${"a".repeat(64)}`;
const current = `__Host-beta-guest=${"b".repeat(64)}`;

it("新規はBot確認後にだけDBに触れ、試遊Cookieを上書きしない", async () => {
  const { env, ctx, prepare, find, insert } = fixture();
  const register = () => request(session, old, { type: "guest", nickname: "テスト" });
  expect((await beta.fetch(register(), env, ctx)).status).toBe(403);
  expect(prepare).not.toHaveBeenCalled();
  const verify = vi.fn(async () =>
    Response.json({ success: true, hostname: env.TRIAL_HOST, action: "guest" }),
  );
  vi.stubGlobal("fetch", verify);
  const req = register();
  req.headers.set("X-Chinitsu-Turnstile", "synthetic");
  const created = await beta.fetch(req, env, ctx);
  expect(created.status).toBe(201);
  expect(created.headers.get("Set-Cookie")).toMatch(
    /^__Host-beta-guest=[0-9a-f]{64}; Max-Age=2592000; Path=\/; Secure; HttpOnly; SameSite=Strict$/,
  );
  expect(verify).toHaveBeenCalledOnce();
  expect(find).not.toHaveBeenCalled();
  expect(insert).toHaveBeenCalledOnce();
});

it("復帰用予備枠もβのCookieだけを対象とし、重複、旧タブや別Originを通さない", async () => {
  const { env, ctx, prepare, find } = fixture();
  env.API_LIMIT.limit.mockImplementation(async (...args: unknown[]) => ({
    success: (args[0] as { key: string }).key.startsWith("recovery:"),
  }));
  const resume = (cookie: string) => request(session, cookie, { type: "resume" });
  const foreign = resume(current);
  foreign.headers.set("Origin", "https://another.example");
  expect((await beta.fetch(foreign, env, ctx)).status).toBe(403);
  for (const req of [
    resume(old),
    request("/api/beta/socket", old),
    request("/api/beta/statistics", current),
  ])
    expect((await beta.fetch(req, env, ctx)).status).toBe(429);
  expect(prepare).not.toHaveBeenCalled();
  expect((await beta.fetch(resume(`${current}; ${current}`), env, ctx)).status).toBe(401);
  expect(find).not.toHaveBeenCalled();
  expect((await beta.fetch(resume(`${old}; ${current}`), env, ctx)).status).toBe(401);
  expect(find).toHaveBeenCalledOnce();
});

it("requires the receipt migration for beta API and cron, not trial or 0026 alone", async () => {
  for (const through of [24, 26, "partial", 27] as const) {
    using db = new DatabaseSync(":memory:");
    migrate(db, through === "partial" ? 26 : through);
    if (through === "partial") {
      const migration = readFileSync("worker/accounts/resume-receipts.sql", "utf8");
      const marker = "INSERT INTO beta_receipt_release (id) VALUES (1);";
      const position = migration.lastIndexOf(marker);
      expect(position).toBeGreaterThan(0);
      expect(migration.slice(position).trim()).toBe(marker);
      db.exec(migration.slice(0, position));
      expect(db.prepare("SELECT id FROM beta_release").get()?.id).toBe(1);
    }
    const adapter = sqlite(db);
    const { env, ctx } = fixture();
    env.DB = {
      prepare(sql: string) {
        return {
          ...adapter.prepare(sql),
          async first() {
            const row = db.prepare(sql).get();
            return row ? { ...row } : null;
          },
        };
      },
    } as unknown as D1Database;
    vi.mocked(nextRecoveryBatch).mockResolvedValue([]);
    const response = await beta.fetch(request("/api/beta/health"), env, ctx);
    expect(response.status, `migration ${through}`).toBe(through === 27 ? 200 : 503);
    if (through === 27)
      await expect(beta.scheduled({} as ScheduledController, env, ctx)).resolves.toBeUndefined();
    else
      await expect(beta.scheduled({} as ScheduledController, env, ctx)).rejects.toThrow(
        /^Beta database unavailable$/,
      );
  }
});

it("専用DBでなければAPIも巡回も止める。識別照会の障害も同様", async () => {
  const { env, ctx, first, find } = fixture();
  const enabled = { ...env, GUEST_RETENTION: "beta-30d" as const };
  for (const fail of [false, true]) {
    if (fail) first.mockRejectedValue(Error("private"));
    else first.mockResolvedValue(null);
    expect(
      (await beta.fetch(request(session, current, { type: "resume" }), enabled, ctx)).status,
    ).toBe(503);
    await expect(beta.scheduled({} as ScheduledController, enabled, ctx)).rejects.toThrow(
      /^Beta database unavailable$/,
    );
  }
  for (const work of [find, purgeInactiveGuests, nextRecoveryBatch, rollTrialBudget, recordUsage])
    expect(work).not.toHaveBeenCalled();
});

it("β卓だけを巡回。削除は明示時のみ、監視異常でも復旧を続ける", async () => {
  const { env, ctx, getByName, trialTable } = fixture();
  vi.mocked(nextRecoveryBatch).mockResolvedValue([
    { roomId: "r", reservationId: "s", playerId: "p" },
  ]);
  const cron = (mode?: "beta-30d") =>
    beta.scheduled({} as ScheduledController, { ...env, GUEST_RETENTION: mode }, ctx);
  await cron();
  expect(purgeInactiveGuests).not.toHaveBeenCalled();
  await cron("beta-30d");
  env.USAGE_SQL.query.mockRejectedValue(Error("private"));
  await expect(cron()).rejects.toThrow(/^Trial maintenance incomplete$/);
  expect(recordUsage).toHaveBeenLastCalledWith(env.DB, expect.any(Number), "unknown");
  expect(purgeInactiveGuests).toHaveBeenCalledOnce();
  expect(purgeExpired).toHaveBeenCalledTimes(3);
  expect(getByName).toHaveBeenCalledTimes(3);
  expect(trialTable).not.toHaveBeenCalled();
});
