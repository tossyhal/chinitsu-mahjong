import { afterEach, expect, it, vi } from "vitest";
import { createClient, type State } from "./client";

const session = { nickname: "たろう", nicknameVersion: 0, sessionId: "synthetic-session" };
const invite = "a".repeat(64);
const preview = {
  roomId: "synthetic-room",
  nickname: "部屋主",
  expiresAt: 100_000,
  mode: "deathmatch",
};

function setup(hash = "") {
  const location = new URL(`https://example.test/${hash}`);
  const browser = new EventTarget();
  const requests: { path: string; body: unknown; headers: Headers }[] = [];
  const replies: Response[] = [];
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    requests.push({
      path,
      body: JSON.parse(String(init.body)),
      headers: new Headers(init.headers),
    });
    const reply = replies.shift();
    if (!reply) throw new Error("no synthetic reply");
    return reply;
  });
  vi.stubGlobal("location", location);
  vi.stubGlobal("window", browser);
  vi.stubGlobal("history", {
    replaceState: (_state: unknown, _unused: string, url: string) => {
      location.href = new URL(url, location.href).href;
    },
  });
  vi.stubGlobal("fetch", fetch);
  let state!: State;
  const client = createClient((next) => (state = next));
  return {
    client,
    requests,
    get state() {
      return state;
    },
    reply(body: unknown, status = 200) {
      replies.push(Response.json(body, { status }));
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

it("ゲスト作成だけに検証済みトークンをヘッダーで送り、本文や他の要求に含めない", async () => {
  const app = setup();
  app.reply({}, 401);
  await app.client.start();
  expect(app.requests[0].headers.has("X-Chinitsu-Turnstile")).toBe(false);
  app.reply(session, 201);
  await app.client.run({ type: "guest", nickname: session.nickname }, "synthetic-token");
  expect(app.requests[1]).toMatchObject({
    path: "/api/session",
    body: { type: "guest", nickname: session.nickname },
  });
  expect(app.requests[1].headers.get("X-Chinitsu-Turnstile")).toBe("synthetic-token");
  app.reply({ room: null });
  await app.client.run({ type: "refresh" }, "must-not-be-sent");
  expect(app.requests[2].headers.has("X-Chinitsu-Turnstile")).toBe(false);
  app.client.dispose();
});

it("送信済みの検証トークンは失敗後も再送せず、新しいトークンでのみ再試行する", async () => {
  const app = setup();
  app.reply({}, 401);
  await app.client.start();
  app.reply({}, 403);
  await app.client.run({ type: "guest", nickname: session.nickname }, "synthetic-once");
  await app.client.run({ type: "guest", nickname: session.nickname }, "synthetic-once");
  expect(app.requests).toHaveLength(2);
  expect(app.state.error).toContain("安全確認");
  expect(JSON.stringify(app.state)).not.toContain("synthetic-once");
  app.reply(session, 201);
  await app.client.run({ type: "guest", nickname: session.nickname }, "synthetic-new");
  expect(app.requests).toHaveLength(3);
  expect(app.state.session).toEqual(session);
  app.client.dispose();
});

it.each([
  [403, "確認できませんでした"],
  [429, "少し待って"],
  [503, "時間をおいて"],
] as const)(
  "ゲスト作成のHTTP %iは再試行方法を示し、応答内容を表示しない",
  async (status, message) => {
    const app = setup();
    app.reply({}, 401);
    await app.client.start();
    app.reply({ error: "synthetic-private-detail" }, status);
    await app.client.run({ type: "guest", nickname: session.nickname }, "synthetic-token");
    expect(app.state.error).toContain(message);
    expect(app.state.error).not.toContain("synthetic-private-detail");
    expect(app.state.session).toBeNull();
    expect(app.state.busy).toBe(false);
    app.client.dispose();
  },
);

it("ゲストの新規受付停止を通信障害と区別する", async () => {
  const app = setup();
  app.reply({}, 401);
  await app.client.start();
  app.reply({ error: "capacity" }, 503);
  await app.client.run({ type: "guest", nickname: session.nickname }, "synthetic-token");
  expect(app.state.error).toContain("新しいゲストの受付を停止");
  app.client.dispose();
});

it("招待を受けたゲストが検証失敗から再試行しても招待を確認する", async () => {
  const app = setup(`#invite=${invite}`);
  app.reply({}, 401);
  await app.client.start();
  expect(location.hash).toBe("");
  app.reply({}, 403);
  await app.client.run({ type: "guest", nickname: session.nickname }, "synthetic-first-token");
  expect(app.state.session).toBeNull();
  app.reply(session, 201);
  app.reply({ preview });
  await app.client.run({ type: "guest", nickname: session.nickname }, "synthetic-second-token");
  expect(app.state.preview).toEqual(preview);
  expect(app.requests.at(-1)?.body).toEqual({
    type: "preview",
    sessionId: session.sessionId,
    invite: { token: invite },
  });
  expect(app.requests.at(-1)?.headers.has("X-Chinitsu-Turnstile")).toBe(false);
  app.client.dispose();
});
