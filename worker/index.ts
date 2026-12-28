import { session } from "./gateway.ts";

type Env = { DB: D1Database };

export default {
  fetch(request: Request, env?: Env) {
    const path = new URL(request.url).pathname;
    if (path === "/api/session") return session(request, env?.DB);
    if (path !== "/api/health") {
      return new Response("Not Found", { status: 404 });
    }

    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
    }

    return Response.json({ status: "ok" }, { headers: { "Cache-Control": "no-store" } });
  },
} satisfies ExportedHandler<Env>;
