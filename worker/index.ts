import { nextRecoveryBatch } from "./accounts/recovery.ts";
import { purgeExpired, purgeInactiveGuests } from "./accounts/retention.ts";
import { reply, session, statistics, type TableContext } from "./gateway.ts";
import { passkey, pendingDeletion } from "./passkey-gateway.ts";
import { connect, roomCommand } from "./room-gateway.ts";

type Env = {
  DB: D1Database;
  GUEST_RETENTION?: string;
  verifyRegistration?: () => Promise<Response | null>;
  checkDatabase?: (db: D1Database) => Promise<boolean>;
  recoveryOnly?: Response;
};

async function recoverSeats(db: D1Database, ctx: TableContext) {
  const batch = await nextRecoveryBatch(db);
  const results = await Promise.allSettled(
    batch.map(async (seat) => {
      const table = ctx.exports.GameTable.getByName(seat.roomId);
      return table.fetch(
        new Request("https://table.invalid/recover", {
          method: "POST",
          body: JSON.stringify(seat),
        }),
      );
    }),
  );
  if (results.some((r) => r.status === "rejected" || !r.value.ok))
    throw Error("Seat recovery incomplete");
}

export default {
  async scheduled(_controller, env, ctx: TableContext) {
    const now = Date.now();
    const [recovery, ...cleanup] = await Promise.allSettled([
      recoverSeats(env.DB, ctx),
      purgeExpired(env.DB, now),
      env.GUEST_RETENTION === "beta-30d" && purgeInactiveGuests(env.DB, now),
    ]);
    if (recovery.status === "rejected") throw recovery.reason;
    if (cleanup.some((result) => result.status === "rejected"))
      throw Error("Expired data cleanup incomplete");
  },

  async fetch(request: Request, env?: Env, ctx?: TableContext): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/api/session")
      return session(
        request,
        env?.DB,
        env?.verifyRegistration,
        env?.recoveryOnly,
        env?.checkDatabase,
      );
    if (env?.checkDatabase && !(await env.checkDatabase(env.DB))) return reply(503);
    if (env?.recoveryOnly && path !== "/api/room" && path !== "/api/socket")
      return env.recoveryOnly;
    if (path === "/api/passkey") return passkey(request, env?.DB, ctx).catch(() => reply(503));
    if (path === "/api/deletion")
      return pendingDeletion(request, env?.DB, ctx).catch(() => reply(503));
    if (path === "/api/statistics") return statistics(request, env?.DB).catch(() => reply(503));
    if (path === "/api/room" || path === "/api/socket") {
      if (!env?.DB || !ctx) return reply(503);
      const result =
        path === "/api/room"
          ? roomCommand(request, env.DB, ctx, env.recoveryOnly)
          : connect(request, env.DB, ctx);
      return result.catch(() => reply(503));
    }
    if (path !== "/api/health") {
      return new Response("Not Found", { status: 404 });
    }

    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
    }

    return Response.json({ status: "ok" }, { headers: { "Cache-Control": "no-store" } });
  },
} satisfies ExportedHandler<Env>;
