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

const asset = vi.fn(async (_request: Request) => new Response("static"));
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
  vi.mocked(gateway.fetch).mockImplementation(async () => new Response("game"));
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

function policy(response: Response) {
  const value = response.headers.get("Content-Security-Policy");
  expect.assert(value);
  const directives: Record<string, string[]> = {};
  for (const part of value.split(";")) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (!name) continue;
    expect(directives).not.toHaveProperty(name);
    directives[name] = sources;
  }
  return directives;
}

it.each([env, guarded])("$CHINITSU_TRIAL の静的資産に通常用の制限を付ける", async (bindings) => {
  vi.mocked(allowsTrial).mockResolvedValue(true);
  for (const path of ["/", "/assets/app.js", "/manifest.webmanifest", "/guest-check.html/other"]) {
    const res = await trial.fetch(request(path), bindings, ctx);
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(policy(res)).toEqual({
      "default-src": ["'self'"],
      "script-src": ["'self'"],
      "style-src": ["'self'"],
      "img-src": ["'self'", "data:"],
      "connect-src": ["'self'", `wss://${settings.TRIAL_HOST}`],
      "frame-src": ["'self'"],
      "manifest-src": ["'self'"],
      "base-uri": ["'none'"],
      "object-src": ["'none'"],
      "form-action": ["'self'"],
      "frame-ancestors": ["'none'"],
    });
  }
});

it.each([env, guarded])(
  "$CHINITSU_TRIAL のゲスト確認ページだけに同一オリジンの親とTurnstileを許可する",
  async (bindings) => {
    vi.mocked(allowsTrial).mockResolvedValue(true);
    for (const path of [
      "/guest-check.html",
      "/guest-check",
      "/guest-check.html?check=1",
      "/other/../guest-check",
    ]) {
      const res = await trial.fetch(request(path), bindings, ctx);
      expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
      expect(policy(res)).toEqual({
        "default-src": ["'none'"],
        "script-src": ["https://challenges.cloudflare.com"],
        "style-src-attr": ["'unsafe-inline'"],
        "frame-src": ["https://challenges.cloudflare.com"],
        "base-uri": ["'none'"],
        "form-action": ["'none'"],
        "frame-ancestors": ["'self'"],
      });
    }
    for (const path of [
      "/guest-check/",
      "/guest-checkx",
      "/guest-check.html.evil",
      "/guest-check%2Ehtml",
    ]) {
      const res = await trial.fetch(request(path), bindings, ctx);
      expect(res.headers.get("X-Frame-Options")).toBe("DENY");
      expect(policy(res)["frame-ancestors"]).toEqual(["'none'"]);
      expect(policy(res)["script-src"]).toEqual(["'self'"]);
    }
  },
);

it("静的応答の状態、本文、既存ヘッダーとHEAD・304を保持して制限を上書きする", async () => {
  vi.mocked(allowsTrial).mockResolvedValue(true);
  asset.mockImplementation(
    async (req) =>
      new Response(req.method === "HEAD" ? null : "partial", {
        status: 206,
        statusText: "Partial Content",
        headers: {
          "Content-Type": "text/plain",
          "Cache-Control": "max-age=60",
          ETag: '"synthetic"',
          "Content-Security-Policy": "default-src *",
          "Referrer-Policy": "unsafe-url",
          "X-Content-Type-Options": "other",
          "X-Frame-Options": "ALLOWALL",
        },
      }),
  );
  for (const method of ["GET", "HEAD"]) {
    const req = new Request(request("/assets/file.txt"), { method });
    const res = await trial.fetch(req, env, ctx);
    expect(asset).toHaveBeenLastCalledWith(req);
    expect(res.status).toBe(206);
    expect(res.statusText).toBe("Partial Content");
    expect(res.headers.get("Content-Type")).toBe("text/plain");
    expect(res.headers.get("Cache-Control")).toBe("max-age=60");
    expect(res.headers.get("ETag")).toBe('"synthetic"');
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(policy(res)["default-src"]).toEqual(["'self'"]);
    expect(await res.text()).toBe(method === "GET" ? "partial" : "");
  }
  for (const method of ["GET", "HEAD"]) {
    asset.mockResolvedValueOnce(
      new Response(null, { status: 304, headers: { ETag: '"synthetic"' } }),
    );
    const res = await trial.fetch(new Request(request("/"), { method }), env, ctx);
    expect(res.status).toBe(304);
    expect(res.body).toBeNull();
    expect(res.headers.get("ETag")).toBe('"synthetic"');
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(policy(res)["frame-ancestors"]).toEqual(["'none'"]);
  }
  asset.mockResolvedValueOnce(Response.redirect("https://example.test/asset", 302));
  const redirect = await trial.fetch(request("/"), env, ctx);
  expect(redirect.status).toBe(302);
  expect(redirect.headers.get("Location")).toBe("https://example.test/asset");
  expect(redirect.headers.get("X-Frame-Options")).toBe("DENY");
});

it("接続先のWSSは認証済みの試遊ホストを使う", async () => {
  vi.mocked(allowsTrial).mockResolvedValue(true);
  const host = "chinitsu-mahjong-trial.another.workers.dev";
  const res = await trial.fetch(new Request(`https://${host}/`), { ...env, TRIAL_HOST: host }, ctx);
  expect(policy(res)["connect-src"]).toEqual(["'self'", `wss://${host}`]);
});

it.each([env, guarded])(
  "$CHINITSU_TRIAL のAPI・WebSocketや認証拒否の応答は変更しない",
  async (bindings) => {
    vi.mocked(allowsTrial).mockResolvedValue(true);
    vi.mocked(limitApi).mockResolvedValue(null);
    for (const path of ["/api/health", "/api/socket"]) {
      const original = new Response("game", { headers: { "X-Test": "unchanged" } });
      vi.mocked(gateway.fetch).mockResolvedValueOnce(original);
      const res = await trial.fetch(request(path), bindings, ctx);
      expect(res).toBe(original);
      expect(res.headers.get("X-Test")).toBe("unchanged");
      expect(res.headers.has("Content-Security-Policy")).toBe(false);
    }
    const rejected = new Response(null, { status: 429 });
    vi.mocked(limitApi).mockResolvedValueOnce(rejected);
    if (bindings.CHINITSU_TRIAL === "guarded")
      expect(await trial.fetch(request("/api/socket"), bindings, ctx)).toBe(rejected);
    const method = await trial.fetch(new Request(request("/"), { method: "POST" }), bindings, ctx);
    expect(method.status).toBe(405);
    expect(method.headers.has("Content-Security-Policy")).toBe(false);
    vi.mocked(allowsTrial).mockResolvedValue(false);
    const denied = await trial.fetch(request("/"), bindings, ctx);
    expect(denied.status).toBe(403);
    expect(denied.headers.has("Content-Security-Policy")).toBe(false);
    expect(asset).not.toHaveBeenCalled();
  },
);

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
  vi.mocked(gateway.fetch).mockResolvedValue(new Response());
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

it.each(["ok", "limit", "unknown"])("再照会後の %s を巡回で一度だけ保存する", async (status) => {
  vi.useFakeTimers();
  try {
    let attempts = 0;
    guarded.USAGE_SQL.query.mockImplementation(async ({ query }: AnalyticsSQLQuery) => {
      if (query.includes("events.workersInvocations")) {
        attempts++;
        if (attempts === 1 || status === "unknown")
          throw Object.assign(Error("private"), { retryable: true });
      }
      return {
        rows: 1,
        data: [{ requests: status === "limit" ? 50_000 : 0, reads: 0, writes: 0, invocations: 0 }],
        statistics: { elapsed_ms: 1, rows_read: 1, bytes_read: 1 },
      };
    });
    const pending = trial.scheduled({} as ScheduledController, guarded, ctx);
    const outcome =
      status === "unknown"
        ? expect(pending).rejects.toThrow(/^Trial maintenance incomplete$/)
        : expect(pending).resolves.toBeUndefined();
    expect(guarded.USAGE_SQL.query).toHaveBeenCalledTimes(3);
    expect(recordUsage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    await outcome;
    expect(guarded.USAGE_SQL.query).toHaveBeenCalledTimes(4);
    expect(guarded.USAGE_SQL.query.mock.calls[3][0]).toEqual(
      guarded.USAGE_SQL.query.mock.calls[0][0],
    );
    expect(recordUsage).toHaveBeenCalledTimes(1);
    expect(recordUsage).toHaveBeenCalledWith(env.DB, expect.any(Number), status);
    expect(gateway.scheduled).toHaveBeenCalledTimes(1);
    expect(rollTrialBudget).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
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
