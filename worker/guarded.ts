import { limitApi, verifyGuest, type AbuseEnv } from "./abuse.ts";
import { recordUsage, rollTrialBudget } from "./accounts/trial-budget.ts";
import type { TableContext } from "./gateway.ts";
import gateway from "./index.ts";
import { readUsage } from "./usage.ts";

export type ProtectedEnv = AbuseEnv & { DB: D1Database; USAGE_SQL: AnalyticsSQLBinding };

const guestPolicy = [
  "default-src 'none'",
  "script-src https://challenges.cloudflare.com",
  "frame-src https://challenges.cloudflare.com",
  "style-src-attr 'unsafe-inline'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join("; ");

function gamePolicy(host: string) {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    `connect-src 'self' wss://${host}`,
    "frame-src 'self'",
    "manifest-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export async function asset(request: Request, env: { ASSETS: Fetcher; TRIAL_HOST: string }) {
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  const path = new URL(request.url).pathname;
  // 静的配信で .html が省略されたURLにリダイレクトされる場合もある。
  const guestCheck = path === "/guest-check.html" || path === "/guest-check";
  const original = await env.ASSETS.fetch(request);
  const response = new Response(original.body, original);
  response.headers.set(
    "Content-Security-Policy",
    guestCheck ? guestPolicy : gamePolicy(env.TRIAL_HOST),
  );
  response.headers.set("Referrer-Policy", "no-referrer");
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("X-Frame-Options", guestCheck ? "SAMEORIGIN" : "DENY");
  return response;
}

export async function guardedApi(
  request: Request,
  env: ProtectedEnv,
  ctx: TableContext,
  checkDatabase?: (db: D1Database) => Promise<boolean>,
) {
  const rejected = await limitApi(request, env);
  if (rejected) {
    const path = new URL(request.url).pathname;
    if (
      rejected.status === 403 ||
      !request.headers.get("Cookie")?.includes("__Host-guest=") ||
      (path !== "/api/session" && path !== "/api/room" && path !== "/api/socket")
    )
      return rejected;
    const overReserve = await limitApi(request, env, true);
    if (overReserve) return overReserve;
  }
  return gateway.fetch(
    request,
    {
      DB: env.DB,
      checkDatabase,
      ...(rejected
        ? { recoveryOnly: rejected }
        : { verifyRegistration: () => verifyGuest(request, env) }),
    },
    ctx,
  );
}

async function monitorUsage(db: D1Database, analytics: AnalyticsSQLBinding, now: number) {
  const status = await readUsage(analytics, now);
  await recordUsage(db, now, status);
  if (status === "unknown") throw Error("Usage unavailable");
}

export async function maintain(
  controller: ScheduledController,
  env: { DB: D1Database; GUEST_RETENTION?: string },
  ctx: TableContext,
  analytics: AnalyticsSQLBinding | null,
) {
  const now = Date.now();
  const results = await Promise.allSettled([
    gateway.scheduled(controller, env, ctx),
    rollTrialBudget(env.DB, now),
    analytics !== null && monitorUsage(env.DB, analytics, now),
  ]);
  if (results.some((result) => result.status === "rejected"))
    throw Error("Trial maintenance incomplete");
}
