import { reply, sameOrigin } from "./gateway.ts";
import { asset, guardedApi, maintain, type ProtectedEnv } from "./guarded.ts";
import { allowsTrial, matchesHost } from "./trial-access.ts";

export { GameTable as BetaTable, InactiveTable as GameTable } from "./table/room.ts";

type Env = ProtectedEnv & {
  ASSETS: Fetcher;
  GUEST_RETENTION?: "beta-30d";
} & (
    | { CHINITSU_BETA: "restricted"; TEAM_DOMAIN: string; POLICY_AUD: string }
    | { CHINITSU_BETA: "public" }
  );

async function betaDatabase(db: D1Database) {
  try {
    const row = await db
      .prepare(
        "SELECT b.id FROM beta_release b JOIN beta_receipt_release r ON r.id = b.id WHERE b.id = 1",
      )
      .first<{ id: number }>();
    return row?.id === 1;
  } catch {
    return false;
  }
}

function tables(ctx: ExecutionContext) {
  return { exports: { GameTable: ctx.exports.BetaTable } };
}

// 同一ホストでは両方のCookieが届く。試遊用を捨ててから内部の認証名に変換する。
const betaCookie = "__Host-beta-guest";
function gameRequest(request: Request, url: URL) {
  const cookies = (request.headers.get("Cookie") ?? "")
    .split(";")
    .map((pair) => pair.trim())
    .filter((pair) => pair.split("=", 1)[0].trim() === betaCookie)
    .map((pair) => pair.replace(betaCookie, "__Host-guest"));
  url.pathname = url.pathname.replace("/api/beta/", "/api/");
  const internal = new Request(url, request);
  if (cookies.length) internal.headers.set("Cookie", cookies.join("; "));
  else internal.headers.delete("Cookie");
  return internal;
}

export default {
  async fetch(request: Request, env, ctx) {
    if (
      !matchesHost(request, env.TRIAL_HOST) ||
      !(
        env.CHINITSU_BETA === "public" ||
        (env.CHINITSU_BETA === "restricted" && (await allowsTrial(request, env)))
      )
    )
      return reply(403);
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return asset(request, env);
    if (!/^\/api\/beta\/(?:session|room|socket|statistics|deletion|health)$/.test(url.pathname))
      return reply(404);
    if (url.pathname !== "/api/beta/health" && !sameOrigin(request)) return reply(403);
    const response = await guardedApi(gameRequest(request, url), env, tables(ctx), betaDatabase);
    const cookie = response.headers.get("Set-Cookie");
    if (!cookie) return response;
    if (!cookie.startsWith("__Host-guest=")) return reply(503);
    response.headers.set("Set-Cookie", cookie.replace("__Host-guest", betaCookie));
    return response;
  },

  async scheduled(controller, env, ctx) {
    if (
      (env.CHINITSU_BETA !== "restricted" && env.CHINITSU_BETA !== "public") ||
      !(await betaDatabase(env.DB))
    )
      throw Error("Beta database unavailable");
    return maintain(
      controller,
      { DB: env.DB, GUEST_RETENTION: env.GUEST_RETENTION },
      tables(ctx),
      env.USAGE_SQL,
    );
  },
} satisfies ExportedHandler<Env>;
