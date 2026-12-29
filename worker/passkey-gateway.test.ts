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

it("T21 戦績反映待ちの退会は卓と本人を必須にし、再認証の送信元を限定する", async () => {
  const base = { sessionId: crypto.randomUUID(), roomId: crypto.randomUUID() };
  const guest = { ...base, confirmed: true };
  function submit(body: object, from = origin, headers = {}) {
    return gateway.fetch(
      new Request(`${from}/api/deletion`, {
        method: "POST",
        headers: {
          Origin: from,
          "Content-Type": "application/json",
          "X-Chinitsu": "1",
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    );
  }
  expect((await submit(guest, origin, { Origin: "https://other.example" })).status).toBe(403);
  expect((await submit(guest, origin, { "X-Chinitsu": "" })).status).toBe(403);
  expect((await submit(base, "http://127.0.0.1:8787")).status).toBe(403);
  expect((await submit(guest, "http://127.0.0.1:8787")).status).toBe(503);
  for (const fields of [
    { sessionId: null },
    { roomId: undefined },
    { confirmed: false },
    { seat: "A" },
    { playerId: "other" },
    { reservationId: "other" },
  ])
    expect((await submit({ ...guest, ...fields })).status).toBe(400);
  expect((await submit({ ...base, response: {} })).status).toBe(400);
  expect((await submit({ ...base, response: {}, challenge: "" })).status).toBe(400);
  expect((await submit(base)).status).toBe(503);
});

it("T21 鍵管理は本人のセッションと用途ごとの項目だけを受け付ける", async () => {
  const sessionId = crypto.randomUUID();
  const proof = { challenge: "a".repeat(43), response: {} };
  for (const type of ["list", "add", "remove", "finishAdd", "deleteAccount"]) {
    const fields = type === "remove" ? { slot: 1 } : {};
    const start = { type, sessionId, ...fields };
    expect((await send(start)).status).toBe(type === "finishAdd" ? 400 : 503);
    expect((await send({ ...start, ...proof })).status).toBe(type === "list" ? 400 : 503);
    expect((await send({ ...start, sessionId: null })).status).toBe(400);
    expect((await send({ ...start, playerId: "other" })).status).toBe(400);
    expect((await send({ ...start, ...proof, challenge: 1 })).status).toBe(400);
    expect((await send(start, { Origin: "https://other.example" })).status).toBe(403);
  }
  for (const slot of [null, "1", true, 0, -1, 1.2, Number.MAX_SAFE_INTEGER + 1]) {
    expect((await send({ type: "remove", sessionId, slot })).status).toBe(400);
  }
});
