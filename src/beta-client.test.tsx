import { afterEach, expect, it, vi } from "vitest";
import type { State } from "./client";

vi.mock("@cloudflare/vite-plugin", () => ({ cloudflare: () => ({ name: "test-cloudflare" }) }));
vi.mock("./passkeys", () => ({
  passkeysAvailable: () => true,
  usePasskey: async () => ({ challenge: "synthetic-challenge", response: { type: "public-key" } }),
}));

const session = { nickname: "友人", nicknameVersion: 0, sessionId: crypto.randomUUID() };
const room = {
  roomId: crypto.randomUUID(),
  mode: "half" as const,
  status: "waiting" as const,
  expiresAt: 100_000,
  revision: 1,
  seat: "B" as const,
  names: { A: "部屋主", B: session.nickname },
  ready: { A: false, B: false },
};
const preview = {
  roomId: room.roomId,
  nickname: room.names.A,
  expiresAt: room.expiresAt,
  mode: room.mode,
};
const result = {
  kind: "surrender",
  loser: "B",
  at: 60_000,
  points: { A: 120_000, B: 80_000 },
  wins: { A: 1, B: 0 },
  chombos: { A: 0, B: 0 },
  durationMs: 55_000,
};
const record = {
  wins: 0,
  losses: 0,
  draws: 0,
  bestStreak: 0,
  netPoints: 0,
  busts: 0,
  knockouts: 0,
  scoredGames: 0,
};
const statistics = { overall: record, deathmatch: record, east: record, half: record };
const token = "a".repeat(64);

class Socket extends EventTarget {
  readyState = 1;
  send = vi.fn();
  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    super();
    sockets.push(this);
  }
  message(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
  }
  close(code = 1006) {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event("close"), { code }));
  }
}

const sockets: Socket[] = [];

async function setup(beta: boolean, hash = "") {
  vi.stubGlobal("__CHINITSU_BETA__", beta);
  vi.resetModules();
  const { createClient } = await import("./client");
  const location = new URL(`https://example.test/${hash}`);
  const browser = new EventTarget();
  const requests: { path: string; body: unknown; headers: Headers }[] = [];
  const replies: Response[] = [];
  vi.stubGlobal("location", location);
  vi.stubGlobal("window", browser);
  vi.stubGlobal("history", {
    replaceState: (_state: unknown, _unused: string, url: string) => {
      location.href = new URL(url, location.href).href;
    },
  });
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    requests.push({
      path,
      body: JSON.parse(String(init.body)),
      headers: new Headers(init.headers),
    });
    const reply = replies.shift();
    if (!reply) throw new Error("no synthetic reply");
    return reply;
  });
  vi.stubGlobal("WebSocket", Socket);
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

function tabStorage() {
  const values = new Map<string, string>();
  const getItem = vi.fn((key: string) => values.get(key) ?? null);
  const setItem = vi.fn((key: string, value: string) => values.set(key, value));
  const removeItem = vi.fn((key: string) => values.delete(key));
  vi.stubGlobal("sessionStorage", { getItem, setItem, removeItem });
  return { values, getItem, setItem, removeItem };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
  sockets.length = 0;
});

it.each([
  ["restricted", true],
  ["public", true],
  [undefined, false],
  ["", false],
  ["closed", false],
  ["players", false],
  ["guarded", false],
  ["true", false],
  ["PUBLIC", false],
] as const)("CHINITSU_BETA=%s では真偽値 %s だけをクライアントに公開する", async (mode, beta) => {
  vi.stubEnv("CHINITSU_BETA", mode);
  vi.resetModules();
  const { default: config } = await import("../vite.config");
  expect(config.define).toEqual({ __CHINITSU_BETA__: JSON.stringify(beta) });
});

it.each(["closed", "players", "guarded"])(
  "試遊モード %s だけでは公開βの通信を有効にしない",
  async (trial) => {
    vi.stubEnv("CHINITSU_BETA", undefined);
    vi.stubEnv("CHINITSU_TRIAL", trial);
    vi.resetModules();
    const { default: config } = await import("../vite.config");
    expect(config.define).toEqual({ __CHINITSU_BETA__: "false" });
  },
);

it.each([false, true])("β=%s の招待・ゲスト・安全確認・WebSocketが同じAPIを使う", async (beta) => {
  const prefix = beta ? "/api/beta" : "/api";
  const app = await setup(beta, `#invite=${token}`);
  app.reply({}, 401);
  await app.client.start();
  expect(location.hash).toBe("");
  app.reply(session, 201);
  app.reply({ preview });
  await app.client.run({ type: "guest", nickname: session.nickname }, "synthetic-turnstile");
  expect(app.state.preview).toEqual(preview);
  expect(app.requests.map(({ path }) => path)).toEqual([
    `${prefix}/session`,
    `${prefix}/session`,
    `${prefix}/room`,
  ]);
  expect(app.requests[1].headers.get("X-Chinitsu-Turnstile")).toBe("synthetic-turnstile");
  expect(app.requests[0].headers.has("X-Chinitsu-Turnstile")).toBe(false);
  expect(app.requests[2].headers.has("X-Chinitsu-Turnstile")).toBe(false);
  expect(app.requests[2].body).toEqual({
    type: "preview",
    sessionId: session.sessionId,
    invite: { token },
  });
  app.reply({ room });
  await app.client.run({ type: "join" });
  expect(app.state.room).toEqual(room);
  expect(app.requests.at(-1)?.path).toBe(`${prefix}/room`);
  expect(app.requests.at(-1)?.body).toEqual({
    type: "join",
    sessionId: session.sessionId,
    roomId: room.roomId,
    invite: { token },
  });
  expect(sockets[0].url).toBe(`wss://example.test${prefix}/socket`);
  app.client.dispose();
});

it.each(["deathmatch", "east", "half"] as const)(
  "公開βの%sでは部屋作成と再戦照会の形式を保持する",
  async (mode) => {
    const app = await setup(true);
    vi.stubGlobal("location", new URL("http://example.test/"));
    app.reply(session);
    app.reply({ room: null });
    await app.client.start();
    const host = { ...room, mode, seat: "A" as const };
    app.reply({ room: host });
    await app.client.run({ type: "create", mode });
    expect(app.state.room).toEqual(host);
    expect(app.requests.at(-1)).toMatchObject({
      path: "/api/beta/room",
      body: { type: "create", mode },
    });
    expect(sockets[0].url).toBe("ws://example.test/api/beta/socket");
    sockets[0].message({ type: "lobby", room: host, generation: 1, connectionId: "synthetic" });
    app.reply({
      serverNow: 10_000,
      rematch: { status: "open", roomId: host.roomId, mode, expiresAt: 70_000 },
    });
    sockets[0].message({ type: "ended", result });
    await vi.waitFor(() => expect(app.state.rematch?.status).toBe("open"));
    expect(app.state.rematch?.mode).toBe(mode);
    expect(app.requests.at(-1)).toMatchObject({
      path: "/api/beta/room",
      body: { type: "rematch", choice: "status", roomId: host.roomId },
    });
    app.client.dispose();
  },
);

it.each([false, true])("β=%s の戦績・パスキー・退会申請が同じAPIを使う", async (beta) => {
  const prefix = beta ? "/api/beta" : "/api";
  const app = await setup(beta);
  app.reply({ ...session, registered: true });
  app.reply({ room: null });
  await app.client.start();
  app.reply(statistics);
  await app.client.openStatistics();
  expect(app.state.statistics).toEqual({ status: "ready", data: statistics });
  app.reply({ slots: [1] });
  await app.client.run({ type: "listPasskeys" });
  expect(app.state.keySlots).toEqual([1]);
  await app.client.run({ type: "closePasskeys" });
  const host = { ...room, seat: "A" as const };
  app.reply({ room: host });
  await app.client.run({ type: "create", mode: "half" });
  expect(app.state.room).toEqual(host);
  sockets[0].message({ type: "pending", result });
  expect(app.state.finished?.status).toBe("pending");
  app.reply({ challenge: "synthetic-challenge" });
  app.reply({ pending: true }, 202);
  await app.client.run({ type: "requestDeletion" });
  expect(app.state.session).toBeNull();
  expect(app.state.ended).toContain("申請を受け付けました");
  expect(app.requests.map(({ path }) => path)).toEqual([
    `${prefix}/session`,
    `${prefix}/room`,
    `${prefix}/statistics`,
    `${prefix}/passkey`,
    `${prefix}/room`,
    `${prefix}/deletion`,
    `${prefix}/deletion`,
  ]);
  for (const request of app.requests)
    expect(request.headers.has("X-Chinitsu-Turnstile")).toBe(false);
  expect(sockets[0].url).toBe(`wss://example.test${prefix}/socket`);
  app.client.dispose();
});

it("βと試遊は接続世代を別キーで読み書きし、互いの値を削除しない", async () => {
  const storage = tabStorage();
  const trialKey = "chinitsu:connection";
  const betaKey = "chinitsu:beta:connection";
  const saved = (generation: number) =>
    JSON.stringify({ roomId: room.roomId, seat: room.seat, generation });
  storage.values.set(trialKey, saved(4));

  const first = await setup(true);
  first.reply(session);
  first.reply({ room });
  await first.client.start();
  expect(storage.getItem.mock.calls).toEqual([[betaKey]]);
  expect(sockets[0].protocols.at(-1)).toBe("open");
  sockets[0].message({ type: "lobby", room, generation: 3, connectionId: "synthetic" });
  expect(storage.values.get(betaKey)).toBe(saved(3));
  expect(storage.values.get(trialKey)).toBe(saved(4));
  first.client.dispose();

  const resumed = await setup(true);
  resumed.reply(session);
  resumed.reply({ room });
  await resumed.client.start();
  expect(sockets[1].protocols.at(-1)).toBe("g.3");
  sockets[1].message({ type: "lobby", room, generation: 4, connectionId: "synthetic" });
  expect(storage.values.get(betaKey)).toBe(saved(4));
  sockets[1].message({ type: "ended", result: { kind: "invalid", reason: "bothMissing" } });
  expect(storage.values.has(betaKey)).toBe(false);
  expect(storage.values.get(trialKey)).toBe(saved(4));
  resumed.client.dispose();

  storage.values.set(betaKey, saved(9));
  storage.getItem.mockClear();
  const trial = await setup(false);
  trial.reply(session);
  trial.reply({ room });
  await trial.client.start();
  expect(storage.getItem.mock.calls).toEqual([[trialKey]]);
  expect(sockets[2].protocols.at(-1)).toBe("g.4");
  sockets[2].message({ type: "lobby", room, generation: 5, connectionId: "synthetic" });
  expect(storage.values.get(trialKey)).toBe(saved(5));
  expect(storage.values.get(betaKey)).toBe(saved(9));
  sockets[2].message({ type: "ended", result: { kind: "invalid", reason: "bothMissing" } });
  expect(storage.values.has(trialKey)).toBe(false);
  expect(storage.values.get(betaKey)).toBe(saved(9));
  trial.client.dispose();
});
