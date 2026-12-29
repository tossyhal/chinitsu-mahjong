import { asset, guardedApi, maintain, type ProtectedEnv } from "./guarded.ts";
import gateway from "./index.ts";
import { allowsTrial } from "./trial-access.ts";

export { GameTable, InactiveTable as BetaTable } from "./table/room.ts";

type Env = {
  DB: D1Database;
  ASSETS: Fetcher;
  TRIAL_HOST: string;
  TEAM_DOMAIN: string;
  POLICY_AUD: string;
} & ({ CHINITSU_TRIAL: "closed" | "players" } | ({ CHINITSU_TRIAL: "guarded" } & ProtectedEnv));

export default {
  async fetch(request: Request, env, ctx) {
    if (
      (env.CHINITSU_TRIAL !== "players" && env.CHINITSU_TRIAL !== "guarded") ||
      !(await allowsTrial(request, env))
    )
      return new Response(null, { status: 403, headers: { "Cache-Control": "no-store" } });
    if (!new URL(request.url).pathname.startsWith("/api/")) return asset(request, env);
    return env.CHINITSU_TRIAL === "guarded"
      ? guardedApi(request, env, ctx)
      : gateway.fetch(request, env, ctx);
  },

  async scheduled(controller, env, ctx) {
    return maintain(
      controller,
      { DB: env.DB },
      ctx,
      env.CHINITSU_TRIAL === "guarded" ? env.USAGE_SQL : null,
    );
  },
} satisfies ExportedHandler<Env>;
