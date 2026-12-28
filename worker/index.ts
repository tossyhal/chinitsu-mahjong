export default {
  fetch(request: Request): Response {
    if (new URL(request.url).pathname !== "/api/health") {
      return new Response("Not Found", { status: 404 });
    }

    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
    }

    return Response.json({ status: "ok" }, { headers: { "Cache-Control": "no-store" } });
  },
} satisfies ExportedHandler;
