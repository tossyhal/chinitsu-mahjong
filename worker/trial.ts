import { limitApi, verifyGuest, type AbuseEnv } from "./abuse.ts";
import { rollTrialBudget } from "./accounts/trial-budget.ts";
import gateway from "./index.ts";
import { allowsTrial } from "./trial-access.ts";

export { GameTable } from "./table/room.ts";

type Env = {
  DB: D1Database;
  ASSETS: Fetcher;
  TRIAL_HOST: string;
  TEAM_DOMAIN: string;
  POLICY_AUD: string;
} & ({ CHINITSU_TRIAL: "closed" | "players" } | ({ CHINITSU_TRIAL: "guarded" } & AbuseEnv));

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
    return env.ASSETS.fetch(request);
  },

  async scheduled(controller, env, ctx) {
    const results = await Promise.allSettled([
      gateway.scheduled(controller, env, ctx),
      rollTrialBudget(env.DB, Date.now()),
    ]);
    if (results.some((result) => result.status === "rejected"))
      throw Error("Trial maintenance incomplete");
  },
} satisfies ExportedHandler<Env>;
