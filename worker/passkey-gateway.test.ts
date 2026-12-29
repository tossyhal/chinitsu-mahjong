import { expect, it } from "vitest";
import gateway from "./index";

const origin = "http://localhost:8787";
const login = { type: "login", sessionId: null };
function send(body: object, headers = {}, base = origin) {
  return gateway.fetch(
    new Request(`${base}/api/passkey`, {
      method: "POST",
      headers: { Origin: base, "Content-Type": "application/json", "X-Chinitsu": "1", ...headers },
      body: JSON.stringify(body),
    }),
  );
}

it("T13/T21 パスキーは指定の開発元と同一サイトのJSON要求に限定する", async () => {
  for (const base of ["https://game.example", "http://127.0.0.1:8787", "http://localhost:8888"]) {
    expect((await send(login, {}, base)).status).toBe(403);
  }
  expect((await send(login, { Origin: "https://game.example" })).status).toBe(403);
  expect((await send(login, { "Sec-Fetch-Site": "same-site" })).status).toBe(403);
  expect((await send(login, { "X-Chinitsu": "" })).status).toBe(403);
  expect((await send(login, { "Content-Type": "text/plain" })).status).toBe(415);
  expect((await send({ ...login, playerId: "other" })).status).toBe(400);
  expect((await send({ type: "register", sessionId: null })).status).toBe(400);
  expect((await send({ ...login, response: "x".repeat(32_768) })).status).toBe(413);
  expect((await send(login)).status).toBe(503);
});
