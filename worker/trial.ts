import { limitApi, verifyGuest, type AbuseEnv } from "./abuse.ts";
import { recordUsage, rollTrialBudget } from "./accounts/trial-budget.ts";
import gateway from "./index.ts";
import { allowsTrial } from "./trial-access.ts";
import { readUsage } from "./usage.ts";

export { GameTable } from "./table/room.ts";

type Env = {
  DB: D1Database;
  ASSETS: Fetcher;
  TRIAL_HOST: string;
  TEAM_DOMAIN: string;
  POLICY_AUD: string;
} & (
  | { CHINITSU_TRIAL: "closed" | "players" }
  | ({ CHINITSU_TRIAL: "guarded"; USAGE_SQL: AnalyticsSQLBinding } & AbuseEnv)
);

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

async function monitorUsage(env: Env, now: number) {
  if (env.CHINITSU_TRIAL !== "guarded") return;
  const status = await readUsage(env.USAGE_SQL, now);
  await recordUsage(env.DB, now, status);
  if (status === "unknown") throw Error("Usage unavailable");
}

export default {
  async fetch(request: Request, env, ctx) {
    if (
      (env.CHINITSU_TRIAL !== "players" && env.CHINITSU_TRIAL !== "guarded") ||
      !(await allowsTrial(request, env))
    )
      return new Response(null, { status: 403, headers: { "Cache-Control": "no-store" } });
    const path = new URL(request.url).pathname;
    if (path.startsWith("/api/")) {
      if (env.CHINITSU_TRIAL !== "guarded") return gateway.fetch(request, env, ctx);
      const rejected = await limitApi(request, env);
      if (rejected) {
        if (
          rejected.status === 403 ||
          !request.headers.get("Cookie")?.includes("__Host-guest=") ||
          (path !== "/api/session" && path !== "/api/room" && path !== "/api/socket")
        )
          return rejected;
        const overReserve = await limitApi(request, env, true);
        if (overReserve) return overReserve;
        return gateway.fetch(request, { DB: env.DB, recoveryOnly: rejected }, ctx);
      }
      return gateway.fetch(
        request,
        { DB: env.DB, verifyRegistration: () => verifyGuest(request, env) },
        ctx,
      );
    }
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
    // 静的配信で .html が省略されたURLにリダイレクトされる場合もある。
    const guestCheck = path === "/guest-check.html" || path === "/guest-check";
    const asset = await env.ASSETS.fetch(request);
    const response = new Response(asset.body, asset);
    response.headers.set(
      "Content-Security-Policy",
      guestCheck ? guestPolicy : gamePolicy(env.TRIAL_HOST),
    );
    response.headers.set("Referrer-Policy", "no-referrer");
    response.headers.set("X-Content-Type-Options", "nosniff");
    response.headers.set("X-Frame-Options", guestCheck ? "SAMEORIGIN" : "DENY");
    return response;
  },

  async scheduled(controller, env, ctx) {
    const now = Date.now();
    const results = await Promise.allSettled([
      gateway.scheduled(controller, { DB: env.DB }, ctx),
      rollTrialBudget(env.DB, now),
      monitorUsage(env, now),
    ]);
    if (results.some((result) => result.status === "rejected"))
      throw Error("Trial maintenance incomplete");
  },
} satisfies ExportedHandler<Env>;
