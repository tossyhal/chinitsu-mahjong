import { renderToString } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { createClient, type State } from "./client";
import type { RoomView } from "./lobby/protocol";
import type { BoardSnapshot, ConfirmedInput } from "./board/protocol";

const session = { nickname: "友人", nicknameVersion: 0, sessionId: crypto.randomUUID() };
const connectionId = crypto.randomUUID();
const preview = {
  roomId: crypto.randomUUID(),
  nickname: "部屋主",
  expiresAt: 100_000,
  mode: "deathmatch" as const,
};
const token = "a".repeat(64);
const emptyStatisticsRecord = {
  wins: 0,
  losses: 0,
  draws: 0,
  bestStreak: 0,
  netPoints: 0,
  busts: 0,
  knockouts: 0,
  scoredGames: 0,
};
const statistics = {
  overall: {
    ...emptyStatisticsRecord,
    wins: 2,
    losses: 1,
    draws: 1,
    bestStreak: 2,
    scoredGames: 3,
    netPoints: 3000,
  },
  deathmatch: {
    ...emptyStatisticsRecord,
    wins: 1,
    losses: 1,
    bestStreak: 1,
    scoredGames: 2,
    netPoints: -1000,
  },
  east: { ...emptyStatisticsRecord, wins: 1, bestStreak: 1, scoredGames: 1, netPoints: 4000 },
  half: emptyStatisticsRecord,
};
const room: RoomView = {
  roomId: preview.roomId,
  mode: "deathmatch",
  status: "waiting",
  expiresAt: preview.expiresAt,
  revision: 1,
  seat: "B",
  names: { A: preview.nickname, B: session.nickname },
  ready: { A: false, B: false },
};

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
function setup(hash = "") {
  const location = new URL(`https://example.test/${hash}`);
  const browser = new EventTarget();
  const replaceState = vi.fn((_state: unknown, _unused: string, url: string) => {
    globalThis.location.href = new URL(url, globalThis.location.href).href;
  });
  const requests: { path: string; body: unknown }[] = [];
  const replies: (Response | Promise<Response>)[] = [];
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    requests.push({ path, body: JSON.parse(String(init.body)) });
    const reply = replies.shift();
    if (!reply) throw new Error("通信失敗");
    return reply;
  });
  vi.stubGlobal("location", location);
  vi.stubGlobal("window", browser);
  vi.stubGlobal("history", { replaceState });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("WebSocket", Socket);
  let state: State;
  const client = createClient((next) => (state = next));
  return {
    client,
    fetch,
    requests,
    replaceState,
    navigate(hash: string) {
      globalThis.location.hash = hash;
      browser.dispatchEvent(new Event("hashchange"));
    },
    get state() {
      return state;
    },
    reply(body: unknown, status = 200) {
      replies.push(Response.json(body, { status }));
    },
    defer() {
      let send!: (response: Response) => void;
      replies.push(
        new Promise<Response>((resolve) => {
          send = resolve;
        }),
      );
      return send;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  sockets.length = 0;
});

function virtualBrowser() {
  class PublicKey {
    static parseCreationOptionsFromJSON = vi.fn((options) => options);
    static parseRequestOptionsFromJSON = vi.fn((options) => options);
    toJSON() {
      return { type: "public-key" };
    }
  }
  const credentials = {
    create: vi.fn(async () => new PublicKey()),
    get: vi.fn(async () => new PublicKey()),
  };
  vi.stubGlobal("location", new URL("http://localhost:8787/"));
  vi.stubGlobal("PublicKeyCredential", PublicKey);
  vi.stubGlobal("navigator", { credentials });
  return credentials;
}

it("T13 パスキー登録は連打を無視し、交代後のセッションでのみ状態を再取得する", async () => {
  const app = setup();
  const credentials = virtualBrowser();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  const registered = { ...session, registered: true, sessionId: "new" };
  const start = { type: "register", sessionId: session.sessionId };
  app.reply({ challenge: "first" });
  app.reply(registered);
  app.reply({ room: null });
  const pending = app.client.run({ type: "registerPasskey" });
  await app.client.run({ type: "loginPasskey" });
  await pending;
  await app.client.run({ type: "registerPasskey" });
  expect(credentials.create).toHaveBeenCalledOnce();
  expect(credentials.get).not.toHaveBeenCalled();
  expect(app.requests.slice(2)).toEqual([
    { path: "/api/passkey", body: start },
    {
      path: "/api/passkey",
      body: { ...start, challenge: "first", response: { type: "public-key" } },
    },
    { path: "/api/room", body: { type: "refresh", sessionId: registered.sessionId } },
  ]);
  expect(app.state.session).toEqual(registered);
});

it("T13 切替の取消は送信せず、検証失敗後も元のゲストを維持する", async () => {
  const app = setup();
  const credentials = virtualBrowser();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  credentials.get.mockRejectedValueOnce(new Error("private"));
  app.reply({ challenge: "one" });
  await app.client.run({ type: "loginPasskey" });
  expect(app.requests).toHaveLength(3);
  expect(app.state.error).not.toContain("private");
  expect(app.state.session).toEqual(session);
  app.reply({ challenge: "two" });
  app.reply({}, 400);
  await app.client.run({ type: "loginPasskey" });
  expect(app.state.session).toEqual(session);
  expect(app.state.busy).toBe(false);
});

it("T21 確定応答消失時は自動再送せず、セッションが交代していたら旧画面を破棄する", async () => {
  const app = setup();
  virtualBrowser();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  for (const current of [session, { ...session, sessionId: "new" }]) {
    app.reply({ challenge: "once" });
    app.reply({}, 503);
    app.reply(current);
    await app.client.run({ type: "registerPasskey" });
    expect(app.requests.at(-1)).toEqual({ path: "/api/session", body: { type: "resume" } });
    expect(app.state.session).toEqual(current === session ? session : null);
  }
  expect(app.requests).toHaveLength(8);
});

it("T13 招待からのログインで確定応答が失われても、再試行や更新で招待に戻れる", async () => {
  for (const committed of [false, true]) {
    const app = setup();
    virtualBrowser();
    vi.stubGlobal("location", new URL(`http://localhost:8787/#invite=${token}`));
    app.reply({}, 401);
    await app.client.start();
    app.reply({ challenge: "one" });
    app.reply({}, 503);
    const current = { ...session, registered: true };
    app.reply(committed ? current : {}, committed ? 200 : 401);
    if (committed) {
      app.reply({ room: null });
      app.reply({ preview });
    }
    await app.client.run({ type: "loginPasskey" });
    if (!committed) {
      expect(app.state.session).toBeNull();
      expect(app.state.error).not.toBe("");
      app.reply({ challenge: "two" });
      app.reply(current);
      app.reply({ room: null });
      app.reply({ preview });
      await app.client.run({ type: "loginPasskey" });
    }
    expect(app.state.session).toEqual(current);
    expect(app.state.preview).toEqual(preview);
  }
});

it("T13 未ログインからの認証で新規ゲストを作らず招待を引き継ぐ", async () => {
  const app = setup(`#invite=${token}`);
  const credentials = virtualBrowser();
  vi.stubGlobal("location", new URL(`http://localhost:8787/#invite=${token}`));
  app.reply({}, 401);
  await app.client.start();
  app.reply({ challenge: "login" });
  app.reply({ ...session, registered: true });
  app.reply({ room: null });
  app.reply({ preview });
  await app.client.run({ type: "loginPasskey" });
  expect(credentials.get).toHaveBeenCalledOnce();
  expect(app.requests[1]).toEqual({
    path: "/api/passkey",
    body: { type: "login", sessionId: null },
  });
  expect(app.state.preview).toEqual(preview);
  expect(app.requests).toHaveLength(5);
});

it.each(["waiting", "starting"] as const)(
  "T10/T13 ゲストの招待経由の再開では、招待を照会せず本人の席へ戻る（%s）",
  async (status) => {
    const app = setup(`#invite=${token}`);
    const seated = { ...room, roomId: crypto.randomUUID(), status };
    app.reply(session);
    app.reply({ room: seated });
    await app.client.start();
    expect(app.replaceState).toHaveBeenCalledWith(null, "", "/");
    expect(app.requests.map(({ body }) => body)).toEqual([
      { type: "resume" },
      { type: "refresh", sessionId: session.sessionId },
    ]);
    expect(app.state.preview).toBeNull();
    expect(app.state.room).toEqual(seated);
    expect(sockets).toHaveLength(1);
    expect(sockets[0].protocols).toContain(`r.${seated.roomId}`);
  },
);

it("T10/T13 ゲストの席照合が失敗したら招待を照会せず、明示更新で本人の席に戻る", async () => {
  const app = setup(`#invite=${token}`);
  app.reply(session);
  app.reply({}, 503);
  await app.client.start();
  expect(app.state.error).not.toBe("");
  expect(app.state.preview).toBeNull();
  expect(sockets).toHaveLength(0);
  app.reply({ room });
  await app.client.run({ type: "refresh" });
  expect(app.requests.slice(1).map(({ body }) => body)).toEqual([
    { type: "refresh", sessionId: session.sessionId },
    { type: "refresh", sessionId: session.sessionId },
  ]);
  expect(app.state.room).toEqual(room);
  expect(sockets).toHaveLength(1);
});

it("T10/T13 ゲストの席照合が失敗しても、更新で未着席なら元の招待だけを確認する", async () => {
  const app = setup(`#invite=${token}`);
  app.reply(session);
  app.reply({}, 503);
  await app.client.start();
  expect(app.state.error).not.toBe("");
  expect(app.requests).toHaveLength(2);
  app.reply({ room: null });
  app.reply({ preview });
  await app.client.run({ type: "refresh" });
  const { sessionId } = session;
  expect(app.requests.slice(1).map(({ body }) => body)).toEqual([
    { type: "refresh", sessionId },
    { type: "refresh", sessionId },
    { type: "preview", sessionId, invite: { token } },
  ]);
  expect(app.state.preview).toEqual(preview);
  expect(sockets).toHaveLength(0);
});

it("T13/T17 招待経由でもパスキーで元の席に戻り、別卓の招待は照会しない", async () => {
  const app = setup();
  virtualBrowser();
  vi.stubGlobal("location", new URL(`http://localhost:8787/#invite=${token}`));
  app.reply({}, 401);
  await app.client.start();
  app.reply({ challenge: "login" });
  app.reply({ ...session, registered: true });
  const seated = { ...room, roomId: crypto.randomUUID(), status: "starting" };
  app.reply({ room: seated });
  await app.client.run({ type: "loginPasskey" });
  expect(app.requests.at(-1)?.body).toEqual({ type: "refresh", sessionId: session.sessionId });
  expect(app.state.preview).toBeNull();
  expect(app.state.room).toEqual(seated);
  expect(sockets[0].protocols).toContain(`r.${seated.roomId}`);
});

it("T13 ゲストの退会を一度だけ送り、成功時に本人の表示を消す", async () => {
  const app = setup();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  const send = app.defer();
  const pending = app.client.run({ type: "deleteAccount" });
  await app.client.run({ type: "deleteAccount" });
  send(Response.json({ deleted: true }));
  await pending;
  expect(app.requests.slice(2)).toEqual([
    {
      path: "/api/session",
      body: { type: "deleteAccount", sessionId: session.sessionId, confirmed: true },
    },
  ]);
  expect(app.state.session).toBeNull();
  expect(app.state.ended).toContain("削除しました");
  expect(app.state.busy).toBe(false);
  const fresh = { ...session, sessionId: crypto.randomUUID() };
  app.reply(fresh, 201);
  await app.client.run({ type: "guest", nickname: fresh.nickname });
  expect(app.state.ended).toBeNull();
  app.reply({ room: { ...room, seat: "A" }, invitation: { token, code: "000001" } });
  await app.client.run({ type: "create" });
  expect(app.requests.at(-1)?.body).toEqual({ type: "create", sessionId: fresh.sessionId });
  expect(sockets).toHaveLength(1);
});

it("T21 登録者は退会専用の再認証を中止でき、確定応答を失っても再送しない", async () => {
  const app = setup();
  const registered = { ...session, registered: true };
  app.reply(registered);
  app.reply({ room: null });
  await app.client.start();
  await app.client.run({ type: "deleteAccount" });
  expect(app.requests).toHaveLength(2);
  const credentials = virtualBrowser();
  credentials.get.mockRejectedValueOnce(new Error("private"));
  app.reply({ challenge: "first" });
  await app.client.run({ type: "deleteAccount" });
  expect(app.state.session).toEqual(registered);
  expect(app.state.error).not.toContain("private");
  app.reply({ challenge: "second" });
  app.reply({}, 503);
  await app.client.run({ type: "deleteAccount" });
  const start = {
    path: "/api/passkey",
    body: { type: "deleteAccount", sessionId: session.sessionId },
  };
  expect(app.requests.slice(2)).toEqual([
    start,
    start,
    {
      path: start.path,
      body: { ...start.body, challenge: "second", response: { type: "public-key" } },
    },
  ]);
  expect(app.state.session).toBeNull();
  expect(app.state.error).toContain("更新");
  expect(app.state.ended).toBeNull();
});

async function openKeys(slots = [1]) {
  const app = setup();
  const credentials = virtualBrowser();
  app.reply({ ...session, registered: true });
  app.reply({ room: null });
  await app.client.start();
  app.reply({ slots });
  await app.client.run({ type: "listPasskeys" });
  return { app, credentials };
}

it("T21 予備鍵の登録は再認証後のセッションで一度だけ行い、最新の番号を再取得する", async () => {
  const { app, credentials } = await openKeys();
  expect(app.state.keySlots).toEqual([1]);
  const second = { ...session, sessionId: "rotated", registered: true };
  app.reply({ challenge: "existing" });
  app.reply({ session: second, options: { challenge: "new" } });
  app.reply({ ...second, sessionId: "updated" });
  app.reply({ slots: [1, 4] });
  const work = app.client.run({ type: "addPasskey" });
  await app.client.run({ type: "addPasskey" });
  await work;
  expect(credentials.get).toHaveBeenCalledOnce();
  expect(credentials.create).toHaveBeenCalledOnce();
  const response = { type: "public-key" };
  expect(app.requests.slice(2).map(({ body }) => body)).toEqual([
    { type: "list", sessionId: session.sessionId },
    { type: "add", sessionId: session.sessionId },
    { type: "add", sessionId: session.sessionId, challenge: "existing", response },
    { type: "finishAdd", sessionId: "rotated", challenge: "new", response },
    { type: "list", sessionId: "updated" },
  ]);
  expect(app.state.keySlots).toEqual([1, 4]);
  expect(app.state.session?.sessionId).toBe("updated");
  expect(app.state.busy).toBe(false);
});

it("T21 再認証後に登録を中止しても交代後の本人を維持し、未登録の鍵を表示しない", async () => {
  const { app, credentials } = await openKeys();
  const second = { ...session, sessionId: "rotated", registered: true };
  app.reply({ challenge: "existing" });
  app.reply({ session: second, options: { challenge: "new" } });
  credentials.create.mockRejectedValueOnce(new Error("private"));
  await app.client.run({ type: "addPasskey" });
  expect(app.state.session).toEqual(second);
  expect(app.state.keySlots).toEqual([1]);
  expect(app.state.error).not.toContain("private");
  expect(app.requests).toHaveLength(5);
  await app.client.run({ type: "closePasskeys" });
  expect(app.state.keySlots).toBeNull();
});

it("T21 登録番号の重複や不正値を拒否し、別タブのセッション交代後には一覧を破棄する", async () => {
  for (const slots of [[1, 1], [0], [1.5], [1, 2, 3, 4, 5, 6, 7, 8, 9]]) {
    const { app } = await openKeys(slots);
    expect(app.state.keySlots).toBeNull();
    expect(app.state.error).not.toBe("");
  }
  const { app, credentials } = await openKeys([1, 4]);
  app.reply({}, 401);
  await app.client.run({ type: "removePasskey", slot: 4 });
  expect(app.state.session).toBeNull();
  expect(app.state.keySlots).toBeNull();
  expect(credentials.get).not.toHaveBeenCalled();
});

it("T21 削除対象は一覧にある番号に限定し、最後の1本は送らない", async () => {
  const { app, credentials } = await openKeys([1, 4]);
  await app.client.run({ type: "removePasskey", slot: 2 });
  app.reply({ challenge: "remove" });
  app.reply({ ...session, sessionId: "new", registered: true });
  app.reply({ slots: [4] });
  await app.client.run({ type: "removePasskey", slot: 1 });
  await app.client.run({ type: "removePasskey", slot: 4 });
  expect(credentials.get).toHaveBeenCalledOnce();
  expect(credentials.create).not.toHaveBeenCalled();
  expect(app.requests[4].body).toMatchObject({
    type: "remove",
    slot: 1,
    sessionId: session.sessionId,
  });
  expect(app.state.keySlots).toEqual([4]);
  expect(app.requests).toHaveLength(6);
});

it("T21 削除の確定応答が失われても認証を再送せず、交代の可能性があれば旧一覧を消す", async () => {
  const { app } = await openKeys([1, 3]);
  app.reply({ challenge: "changing" });
  app.reply({}, 503);
  await app.client.run({ type: "removePasskey", slot: 3 });
  expect(app.requests).toHaveLength(5);
  expect(app.state.keySlots).toBeNull();
  expect(app.state.session).toBeNull();
  expect(app.state.error).not.toBe("");
});

const rename = { type: "rename", nickname: "新しい名前" } as const;

it("名前変更は本人のセッションに一度だけ送り、成功を確認して反映する", async () => {
  const app = setup();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  const respond = app.defer();
  const pending = app.client.run(rename);
  await app.client.run(rename);
  expect(app.requests.slice(2)).toEqual([
    { path: "/api/session", body: { ...rename, nicknameVersion: 0, sessionId: session.sessionId } },
  ]);
  expect(app.state.busy).toBe(true);
  expect(app.state.session).toEqual(session);
  const renamed = { ...session, nickname: rename.nickname, nicknameVersion: 5000 };
  respond(Response.json({ ...renamed, generation: 1, expiresAt: 100_000 }));
  await pending;
  expect(app.state.session).toEqual(renamed);
  expect(app.state.busy).toBe(false);
  expect(app.state.error).toBe("");
  expect(sockets).toHaveLength(0);
});

it("名前変更に失敗したり、応答が要求と違ったりしても別の名前や本人に切り替えない", async () => {
  const app = setup();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  for (const status of [400, 409, 503]) {
    app.reply({ error: "secret" }, status);
    await app.client.run(rename);
    expect(app.state.session).toEqual(session);
    expect(app.state.error).not.toBe("");
    expect(app.state.error).not.toContain("secret");
  }
  for (const invalid of [session, { sessionId: "other", nickname: rename.nickname }]) {
    app.reply(invalid);
    await app.client.run(rename);
    expect(app.state.session).toEqual(session);
    expect(app.state.error).not.toBe("");
  }
  app.reply({}, 401);
  await app.client.run(rename);
  expect(app.state.session).toBeNull();
  const count = app.requests.length;
  await app.client.run(rename);
  expect(app.requests).toHaveLength(count);
});

it("改名の応答消失後は本人名を再照合し、別タブの変更を上書きしない", async () => {
  const app = setup();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  const other = { ...session, nickname: "別タブの変更", nicknameVersion: 12_000 };
  app.reply({}, 503);
  app.reply(other);
  await app.client.run(rename);
  expect(app.requests.at(-1)).toEqual({ path: "/api/session", body: { type: "resume" } });
  expect(app.state.session).toEqual(other);
  expect(app.state.error).not.toBe("");
});

it.each([409, 503])(
  "名前変更の %s でも再取得で保存済みなら反映し、次回は新しい版で送る",
  async (status) => {
    const app = setup();
    app.reply(session);
    app.reply({ room: null });
    await app.client.start();
    const saved = { ...session, nickname: rename.nickname, nicknameVersion: 12000 };
    app.reply({}, status);
    app.reply(saved);
    await app.client.run(rename);
    expect(app.state.session).toEqual(saved);
    expect(app.state.error).toBe("");
    app.reply({}, 429);
    await app.client.run({ type: "rename", nickname: session.nickname });
    expect(app.requests.at(-1)?.body).toEqual({
      type: "rename",
      ...session,
      nicknameVersion: 12000,
    });
    expect(app.state.session).toEqual(saved);
  },
);

it("同じ部屋の同じ席に別タブで入り直しても本人名を更新する", async () => {
  const app = setup();
  app.reply(session);
  app.reply({ room });
  await app.client.start();
  sockets[0].message({ type: "lobby", connectionId, room, generation: 1 });
  app.reply({ room: { ...room, revision: 3, names: { ...room.names, B: rename.nickname } } });
  await app.client.run({ type: "refresh" });
  expect(app.state.session?.nickname).toBe(rename.nickname);
});

it("別タブでの改名後に待機室を開いたときは本人の表示名も合わせる", async () => {
  const app = setup();
  app.reply(session);
  app.reply({ room: { ...room, names: { ...room.names, B: rename.nickname } } });
  await app.client.start();
  expect(app.state.session).toEqual({ ...session, nickname: rename.nickname });
});

it("招待確認中・着席中は名前変更を送らず、破棄後の応答も反映しない", async () => {
  const app = setup(`#invite=${token}`);
  app.reply(session);
  app.reply({ room: null });
  app.reply({ preview });
  await app.client.start();
  await app.client.run(rename);
  expect(app.requests).toHaveLength(3);
  app.reply({ room });
  await app.client.run({ type: "join" });
  await app.client.run(rename);
  expect(app.requests).toHaveLength(4);
  app.client.dispose();

  const lobby = setup();
  lobby.reply(session);
  lobby.reply({ room: null });
  await lobby.client.start();
  const respond = lobby.defer();
  const pending = lobby.client.run(rename);
  lobby.client.dispose();
  respond(Response.json({ ...session, nickname: rename.nickname }));
  await pending;
  expect(lobby.state.session).toEqual(session);
});

it("本人がロビーで戦績を開いたときだけ一度取得する", async () => {
  const app = setup();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  expect(app.requests.map((request) => request.path)).toEqual(["/api/session", "/api/room"]);
  expect(app.state.statistics).toEqual({ status: "closed" });

  const respond = app.defer();
  const first = app.client.openStatistics();
  const duplicate = app.client.openStatistics();
  expect(app.state.statistics).toEqual({ status: "loading" });
  expect(app.requests.at(-1)).toEqual({
    path: "/api/statistics",
    body: { sessionId: session.sessionId },
  });
  expect(app.requests).toHaveLength(3);
  const [, init] = app.fetch.mock.calls[2];
  expect(init.method).toBe("POST");
  expect(init.cache).toBe("no-store");
  expect(new Headers(init.headers).get("X-Chinitsu")).toBe("1");
  expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
  respond(Response.json(statistics));
  await Promise.all([first, duplicate]);
  expect(app.state.statistics).toEqual({ status: "ready", data: statistics });
  await app.client.openStatistics();
  expect(app.requests).toHaveLength(3);
});

it("破棄後に取得が完了しても状態を通知しない", async () => {
  const app = setup();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  const reply = app.defer();
  const pending = app.client.openStatistics();
  const before = app.state;
  app.client.dispose();
  reply(Response.json(statistics));
  await pending;
  expect(app.state).toBe(before);
});

it.each([200, 401])("閉じて開き直した後の古い戦績応答 %s を無視する", async (status) => {
  const app = setup();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  const oldReply = app.defer();
  const oldRequest = app.client.openStatistics();
  const signal = app.fetch.mock.calls.at(-1)?.[1].signal;
  app.client.closeStatistics();
  expect(signal?.aborted).toBe(true);
  expect(app.state.statistics).toEqual({ status: "closed" });
  const newReply = app.defer();
  const newRequest = app.client.openStatistics();
  oldReply(Response.json(status === 200 ? statistics : {}, { status }));
  await oldRequest;
  expect(app.state.statistics).toEqual({ status: "loading" });
  expect(app.state.session).toEqual(session);
  newReply(Response.json(statistics));
  await newRequest;
  expect(app.state.statistics).toEqual({ status: "ready", data: statistics });
});

it.each([200, 401])("新しい戦績の表示後に届いた古い応答 %s を無視する", async (status) => {
  const app = setup();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  const oldReply = app.defer();
  const oldRequest = app.client.openStatistics();
  app.client.closeStatistics();
  const current = {
    overall: emptyStatisticsRecord,
    deathmatch: emptyStatisticsRecord,
    east: emptyStatisticsRecord,
    half: emptyStatisticsRecord,
  };
  app.reply(current);
  await app.client.openStatistics();
  oldReply(Response.json(status === 200 ? statistics : {}, { status }));
  await oldRequest;
  expect(app.state.session).toEqual(session);
  expect(app.state.statistics).toEqual({ status: "ready", data: current });
});

it("失敗後に再試行でき、戦績取得の401では本人の状態を破棄する", async () => {
  const app = setup();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  app.reply({}, 503);
  await app.client.openStatistics();
  expect(app.state.statistics.status).toBe("error");
  app.reply(statistics);
  await app.client.openStatistics();
  expect(app.state.statistics).toEqual({ status: "ready", data: statistics });
  app.client.closeStatistics();
  app.reply({}, 401);
  await app.client.openStatistics();
  expect(app.state.session).toBeNull();
  expect(app.state.statistics).toEqual({ status: "closed" });
  expect(app.state.error).toContain("セッションが切れました");
  const count = app.requests.length;
  await app.client.openStatistics();
  expect(app.requests).toHaveLength(count);
});

it("別の通信での失効と別ゲストへの切替後、以前の戦績は現れない", async () => {
  const app = setup();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  const oldReply = app.defer();
  const oldRequest = app.client.openStatistics();
  app.reply({}, 401);
  await app.client.run({ type: "refresh" });
  expect(app.state.session).toBeNull();
  expect(app.state.statistics).toEqual({ status: "closed" });
  const other = { nickname: "別のゲスト", nicknameVersion: 0, sessionId: crypto.randomUUID() };
  app.reply(other);
  await app.client.run({ type: "guest", nickname: other.nickname });
  const newReply = app.defer();
  const newRequest = app.client.openStatistics();
  oldReply(Response.json(statistics));
  await oldRequest;
  expect(app.state.session).toEqual(other);
  expect(app.state.statistics).toEqual({ status: "loading" });
  const otherStatistics = {
    overall: emptyStatisticsRecord,
    deathmatch: emptyStatisticsRecord,
    east: emptyStatisticsRecord,
    half: emptyStatisticsRecord,
  };
  newReply(Response.json(otherStatistics));
  await newRequest;
  expect(app.state.statistics).toEqual({ status: "ready", data: otherStatistics });
  expect(app.requests.at(-1)).toEqual({
    path: "/api/statistics",
    body: { sessionId: other.sessionId },
  });
});

it("ロビーから移動すると取得を取り消し、遅着も反映しない", async () => {
  const app = setup();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  const oldReply = app.defer();
  const oldRequest = app.client.openStatistics();
  app.reply({ room: { ...room, seat: "A" } });
  await app.client.run({ type: "create" });
  expect(app.state.statistics).toEqual({ status: "closed" });
  const count = app.requests.length;
  await app.client.openStatistics();
  expect(app.requests).toHaveLength(count);
  oldReply(Response.json(statistics));
  await oldRequest;
  expect(app.state.statistics).toEqual({ status: "closed" });
  app.client.dispose();
});

it.each([
  { ...statistics, overall: { ...statistics.overall, wins: -1 } },
  { ...statistics, overall: { ...statistics.overall, scoredGames: 5 } },
  { ...statistics, deathmatch: { ...statistics.deathmatch, scoredGames: 1 } },
  { ...statistics, east: emptyStatisticsRecord },
  { ...statistics, overall: { ...statistics.overall, netPoints: "3000" } },
  { ...statistics, east: null },
])("不正な戦績応答を表示せず再試行可能にする %#", async (response) => {
  const app = setup();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  app.reply(response);
  await app.client.openStatistics();
  expect(app.state.statistics.status).toBe("error");
  app.reply(statistics);
  await app.client.openStatistics();
  expect(app.state.statistics).toEqual({ status: "ready", data: statistics });
});

it("招待を履歴から除き、再開時には確認だけを行い、明示参加で初めて席を要求する", async () => {
  const app = setup(`#invite=${token}`);
  app.reply({ ...session, generation: 99, expiresAt: 10_000 });
  app.reply({ room: null });
  app.reply({ preview });
  await app.client.start();
  expect(app.replaceState).toHaveBeenCalledWith(null, "", "/");
  expect(app.state.session).toEqual(session);
  expect(app.state.preview).toEqual(preview);
  expect(app.state.invitation).toBeNull();
  const invite = { token };
  const { sessionId } = session;
  expect(app.requests).toEqual([
    { path: "/api/session", body: { type: "resume" } },
    { path: "/api/room", body: { type: "refresh", sessionId } },
    { path: "/api/room", body: { type: "preview", sessionId, invite } },
  ]);
  expect(sockets).toHaveLength(0);
  app.reply({ room });
  await Promise.all([app.client.run({ type: "join" }), app.client.run({ type: "join" })]);
  expect(app.requests.slice(3)).toEqual([
    { path: "/api/room", body: { type: "join", sessionId, roomId: preview.roomId, invite } },
  ]);
  for (const [, init] of app.fetch.mock.calls) {
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("X-Chinitsu")).toBe("1");
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
  }
  expect(app.state.preview).toBeNull();
  expect(app.state.room).toEqual(room);
  expect(sockets).toHaveLength(1);
  expect(sockets[0].url).toBe("wss://example.test/api/socket");
  expect(sockets[0].protocols).toEqual([
    "chinitsu-v1",
    `s.${sessionId}`,
    `r.${room.roomId}`,
    "open",
  ]);
});

it.each(["deathmatch", "east", "half"] as const)(
  "作成時に形式%sを送り、待機中も同じ形式を保持する",
  async (mode) => {
    const app = setup();
    app.reply(session);
    app.reply({ room: null });
    await app.client.start();
    const host = { ...room, seat: "A", mode };
    app.reply({ room: host });
    await app.client.run({ type: "create", mode });
    expect(app.requests.at(-1)?.body).toEqual({
      type: "create",
      sessionId: session.sessionId,
      mode,
    });
    expect(app.state.room?.mode).toBe(mode);
    sockets[0].message({ type: "lobby", connectionId, generation: 1, room: host });
    expect(app.state.room?.mode).toBe(mode);
    sockets[0].message({
      type: "lobby",
      connectionId,
      generation: 1,
      room: { ...host, mode: mode === "half" ? "east" : "half" },
    });
    expect(app.state.room?.mode).toBe(mode);
  },
);

it.each(["deathmatch", "east", "half"] as const)(
  "招待形式%sを確認してから同じ形式の席に参加する",
  async (mode) => {
    const app = setup();
    app.reply(session);
    app.reply({ room: null });
    await app.client.start();
    app.reply({ preview: { ...preview, mode } });
    await app.client.run({ type: "preview", code: "001234" });
    expect(app.state.preview?.mode).toBe(mode);
    app.reply({ room: { ...room, mode } });
    await app.client.run({ type: "join" });
    expect(app.state.room?.mode).toBe(mode);
    expect(app.requests.at(-1)?.body).toEqual({
      type: "join",
      sessionId: session.sessionId,
      roomId: room.roomId,
      invite: { code: "001234" },
    });
  },
);

it("旧形式の欠落はデスマッチにし、不明な形式や確認済みと違う形式への参加は拒否する", async () => {
  const app = setup();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  const { mode: _mode, ...legacy } = preview;
  app.reply({ preview: legacy });
  await app.client.run({ type: "preview", code: "001234" });
  expect(app.state.preview?.mode).toBe("deathmatch");
  app.reply({ room: { ...room, mode: "half" } });
  await app.client.run({ type: "join" });
  expect(app.state.room).toBeNull();
  expect(sockets).toHaveLength(0);
  await app.client.run({ type: "cancelPreview" });
  app.reply({ preview: { ...preview, mode: "unknown" } });
  await app.client.run({ type: "preview", code: "001234" });
  expect(app.state.preview).toBeNull();
  expect(app.state.error).not.toBe("");
});

it("旧卓のHTTP応答と待機通知に形式がなければデスマッチとして再開する", async () => {
  const app = setup();
  const { mode: _mode, ...legacy } = room;
  app.reply(session);
  app.reply({ room: legacy });
  await app.client.start();
  expect(app.state.room?.mode).toBe("deathmatch");
  sockets[0].message({ type: "lobby", connectionId, generation: 1, room: legacy });
  expect(app.state.room?.mode).toBe("deathmatch");
  sockets[0].message({
    type: "lobby",
    connectionId,
    generation: 1,
    room: { ...legacy, mode: "invalid" },
  });
  expect(app.state.room?.mode).toBe("deathmatch");
});

const player = { points: 100_000, handCount: 13, riichi: null, river: [], melds: [] };
const snapshot: BoardSnapshot = {
  matchId: "match",
  handId: "hand",
  version: 1,
  board: {
    seat: "B",
    dealer: "B",
    honba: 0,
    deposits: 0,
    wallRemaining: 9,
    players: { A: player, B: player },
    status: "ongoing",
    hand: { concealed: [], drawn: { id: "drawn", rank: 3 } },
    phase: { kind: "discard", seat: "B" },
  },
  decision: { receiptId: 1, seat: "B", openedAt: 10, deadline: 60_010, phase: "discard" },
  reserveMs: { A: 40_000, B: 40_000 },
  lastOperationId: null,
};
const input: ConfirmedInput = {
  matchId: "match",
  handId: "hand",
  version: 1,
  receiptId: 1,
  operationId: "op",
  action: { type: "discard" },
  tileIds: ["drawn"],
};

async function resume() {
  vi.useFakeTimers();
  const app = setup();
  app.reply(session);
  app.reply({ room });
  await app.client.start();
  expect(app.requests[1].body).toEqual({ type: "refresh", sessionId: session.sessionId });
  return app;
}

function tabStorage() {
  const storage = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  return storage;
}

it.each(["本人照会", "席照合", "最初の局面受信前"])(
  "T11/T17 再読込時の一時障害（%s）後は、このタブで確認した世代だけで復帰する",
  async (failure) => {
    tabStorage();
    const before = await resume();
    sockets[0].message({ type: "snapshot", generation: 4, snapshot });
    before.client.dispose();
    const app = setup(`#invite=${token}`);
    if (failure === "本人照会") app.fetch.mockRejectedValueOnce(new TypeError());
    app.reply(session);
    if (failure === "席照合") app.reply({}, 503);
    app.reply({ room: { ...room, status: "starting" } });
    await app.client.start();
    if (failure === "最初の局面受信前") sockets[1].close();
    await vi.advanceTimersByTimeAsync(1000);
    const attempts = sockets.slice(1).map((ws) => ws.protocols.at(-1));
    expect(attempts).toEqual(failure === "最初の局面受信前" ? ["g.4", "g.4"] : ["g.4"]);
    for (const { body } of app.requests) expect(body).not.toMatchObject({ type: "preview" });
    const current = sockets.at(-1)!;
    current.message({ type: "snapshot", generation: 5, snapshot });
    expect(app.state.board.connection).toBe("connected");
    expect(app.state.board.snapshot).toEqual(snapshot);
    expect(current.send).not.toHaveBeenCalled();
    expect(app.state.error).toBe("");
  },
);

it("T17 交代後の再読込でも前の世代を使い、拒否されたら本人の操作を待つ", async () => {
  const storage = tabStorage();
  const before = await resume();
  sockets[0].message({ type: "lobby", room, generation: 4, connectionId });
  sockets[0].message({ type: "replaced" });
  before.client.dispose();
  expect([...storage.values()].map((value) => JSON.parse(value))).toEqual([
    { roomId: room.roomId, seat: room.seat, generation: 4 },
  ]);
  const app = await resume();
  expect(sockets[1].protocols.at(-1)).toBe("g.4");
  sockets[1].close(4001);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sockets).toHaveLength(2);
  app.reply({ room });
  await app.client.run({ type: "refresh" });
  expect(sockets[2].protocols.at(-1)).toBe("open");
  sockets[2].message({ type: "snapshot", generation: 9, snapshot });
  sockets[2].message({ type: "ended", result: { kind: "invalid", reason: "bothMissing" } });
  expect(storage.size).toBe(0);
});

it.each(["保存不可", "別卓", "別席", "破損"])(
  "T17 照会をやり直してもこの席の世代を確認できなければ初回専用で接続する（%s）",
  async (kind) => {
    vi.useFakeTimers();
    if (kind !== "保存不可") {
      const storage = tabStorage();
      const saved = {
        roomId: kind === "別卓" ? crypto.randomUUID() : room.roomId,
        seat: kind === "別席" ? "A" : room.seat,
        generation: 7,
      };
      storage.set("chinitsu:connection", kind === "破損" ? "{" : JSON.stringify(saved));
    }
    const app = setup();
    app.reply(session);
    app.reply({}, 503);
    app.reply({ room });
    await app.client.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets[0].protocols.at(-1)).toBe("first");
    sockets[0].message({ type: "replaced" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
  },
);

it("T11 復帰中の通信断が続いても同じ世代だけで再試行し、2回で打ち切る", async () => {
  const app = await resume();
  sockets[0].message({ type: "snapshot", generation: 4, snapshot });
  for (let i = 0; i < 4; i++) {
    sockets[i].close();
    await vi.advanceTimersByTimeAsync(1000);
  }
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sockets.slice(1).map((ws) => ws.protocols.at(-1))).toEqual(["g.4", "g.4", "g.4"]);
  expect(app.state.error).toContain("更新");
});

it.each([401, 403, 429, 503])(
  "T11 初回照会の再試行は一時障害だけ最大2回まで（%i）",
  async (status) => {
    vi.useFakeTimers();
    const app = setup();
    for (let i = 0; i < 4; i++) app.reply({}, status);
    await app.client.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(app.requests).toHaveLength(status === 503 ? 3 : 1);
    expect(app.state.busy).toBe(false);
    expect(sockets).toHaveLength(0);
  },
);

it.each(["破棄", "明示更新", "別操作"])("T11 初回の再照会待ちを取り消す（%s）", async (action) => {
  vi.useFakeTimers();
  const app = setup();
  app.reply(session);
  app.reply({}, 503);
  await app.client.start();
  if (action === "破棄") app.client.dispose();
  else if (action === "明示更新") {
    app.reply({ room: null });
    await app.client.run({ type: "refresh" });
  } else {
    app.reply(statistics);
    await app.client.openStatistics();
  }
  const before = app.state;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(app.state).toBe(before);
  expect(app.requests).toHaveLength(action === "破棄" ? 2 : 3);
});

it("T10 席の照合後に招待の確認で失敗しても自動再試行しない", async () => {
  vi.useFakeTimers();
  const app = setup(`#invite=${token}`);
  app.reply(session);
  app.reply({ room: null });
  app.reply({}, 503);
  await app.client.start();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(app.requests).toHaveLength(3);
  expect(app.requests[2].body).toMatchObject({ type: "preview" });
  expect(app.state.error).toContain("更新");
  expect(sockets).toHaveLength(0);
});

it("T10 復帰の再照会で未着席なら元の招待を一度だけ確認し、自動参加しない", async () => {
  vi.useFakeTimers();
  const app = setup(`#invite=${token}`);
  app.reply(session);
  app.reply({}, 503);
  app.reply({ room: null });
  app.reply({ preview });
  await app.client.start();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(app.requests.map(({ body }) => body)).toEqual([
    { type: "resume" },
    { type: "refresh", sessionId: session.sessionId },
    { type: "refresh", sessionId: session.sessionId },
    { type: "preview", sessionId: session.sessionId, invite: { token } },
  ]);
  expect(app.state.preview).toEqual(preview);
  expect(sockets).toHaveLength(0);
});

it("待機中に確定した世代で復帰し、同じ接続で対局へ移り、未達の入力だけを再送する", async () => {
  const app = await resume();
  const first = sockets[0];
  first.message({ type: "lobby", connectionId, room, generation: 4 });
  first.close();
  vi.runAllTimers();
  const second = sockets[1];
  expect(second.protocols.at(-1)).toBe("g.4");
  second.message({ type: "lobby", connectionId: crypto.randomUUID(), room, generation: 5 });
  first.message({
    type: "lobby",
    connectionId,
    room: { ...room, status: "expired" },
    generation: 4,
  });
  first.close(4001);
  second.message({ type: "snapshot", generation: 4, snapshot });
  expect(app.client.confirm(input)).toBe(false);
  second.message({ type: "snapshot", generation: 5, snapshot });
  expect(app.state.room?.status).toBe("starting");
  expect(app.state.board.snapshot).toEqual(snapshot);
  expect(app.client.confirm(input)).toBe(true);
  expect(app.client.confirm(input)).toBe(false);
  expect(second.send.mock.calls).toEqual([[JSON.stringify(input)]]);
  second.close();
  vi.runAllTimers();
  const third = sockets[2];
  expect(third.protocols.at(-1)).toBe("g.5");
  expect(third.send).not.toHaveBeenCalled();
  third.message({ type: "snapshot", generation: 6, snapshot });
  expect(third.send.mock.calls).toEqual([[JSON.stringify(input)]]);
  third.close();
  vi.runAllTimers();
  sockets[3].message({ type: "snapshot", generation: 7, snapshot });
  expect(sockets[3].send).not.toHaveBeenCalled();
});

it.each(["replaced", "4001", "rejected", "unconfirmed"])(
  "失効・未確定時は明示更新まで接続しない: %s",
  async (reason) => {
    const app = await resume();
    const first = sockets[0];
    if (reason === "4001" || reason === "replaced")
      first.message({ type: "lobby", connectionId, room, generation: 3 });
    if (reason === "replaced" || reason === "rejected") first.message({ type: reason });
    first.close(reason === "4001" ? 4001 : 1006);
    vi.runAllTimers();
    expect(sockets).toHaveLength(1);
    expect(app.state.error).not.toBe("");
    expect(app.client.confirm(input)).toBe(false);
    app.reply({ room });
    await app.client.run({ type: "refresh" });
    expect(sockets[1].protocols.at(-1)).toBe("open");
    sockets[1].message({ type: "snapshot", generation: 7, snapshot });
    expect(app.state.board.connection).toBe("connected");
  },
);

it.each([null, 4])(
  "T17 recovery: startup invite uses only a known generation (%s)",
  async (saved) => {
    const storage = tabStorage();
    if (saved)
      storage.set(
        "chinitsu:connection",
        JSON.stringify({ roomId: room.roomId, seat: room.seat, generation: saved }),
      );
    const app = setup(`#invite=${token}`);
    app.reply(session);
    app.reply({ room: { ...room, status: "starting" } });
    await app.client.start();
    expect(sockets[0].protocols.at(-1)).toBe(saved ? `g.${saved}` : "first");
    app.client.dispose();
  },
);

it.each([null, 4])(
  "T17 recovery: invite during startup seat lookup uses only a known generation (%s)",
  async (saved) => {
    const storage = tabStorage();
    if (saved)
      storage.set(
        "chinitsu:connection",
        JSON.stringify({ roomId: room.roomId, seat: room.seat, generation: saved }),
      );
    const app = setup();
    app.reply(session);
    const reply = app.defer();
    const starting = app.client.start();
    await vi.waitFor(() => expect(app.requests).toHaveLength(2));
    app.navigate(`#invite=${token}`);
    reply(Response.json({ room: { ...room, status: "starting" } }));
    await starting;
    expect(sockets[0].protocols.at(-1)).toBe(saved ? `g.${saved}` : "first");
    app.client.dispose();
  },
);

it("T17 recovery: standalone rejection can be manually resynchronized", async () => {
  const app = await resume();
  const old = sockets[0];
  old.message({ type: "snapshot", generation: 4, snapshot });
  expect(app.client.confirm(input)).toBe(true);
  old.message({ type: "rejected" });
  expect(app.state.board.connection).toBe("rejected");
  app.reply({ room: { ...room, status: "starting" } });
  await app.client.run({ type: "refresh" });
  expect(sockets).toHaveLength(2);
  expect(sockets[1].protocols.at(-1)).toBe("open");
  expect(app.client.confirm({ ...input, operationId: "new" })).toBe(false);
  old.message({ type: "snapshot", generation: 4, snapshot });
  old.message({ type: "replaced" });
  old.close(4001);
  sockets[1].message({ type: "snapshot", generation: 5, snapshot });
  expect(app.state.board.connection).toBe("connected");
  expect(sockets[1].send).not.toHaveBeenCalled();
  expect(app.client.confirm({ ...input, operationId: "new" })).toBe(true);
  app.client.dispose();
});

it.each(["ready", "refresh"] as const)(
  "T10/T11/T17 lobby recovery: %s reports starting before the first snapshot",
  async (source) => {
    const storage = tabStorage();
    const app = await resume();
    const old = sockets[0];
    const waiting = { ...room, ready: { A: false, B: true } };
    const starting = {
      ...waiting,
      status: "starting" as const,
      ready: { A: true, B: true },
      revision: 2,
    };
    old.message({ type: "lobby", connectionId, room, generation: 1 });
    expect(JSON.parse(storage.get("chinitsu:connection")!)).toMatchObject({ generation: 1 });
    app.navigate(`#invite=${token}`);
    app.reply({ room: source === "ready" ? starting : waiting });
    await app.client.run({ type: "ready" });
    expect(app.requests.at(-1)?.body).toMatchObject({ type: "ready", connectionId });
    expect(sockets).toHaveLength(1);
    if (source === "refresh") {
      app.reply({ room: waiting });
      await app.client.run({ type: "refresh" });
      expect(sockets).toHaveLength(1);
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
    expect(app.state.board.snapshot).toBeNull();
    app.reply({ room: starting });
    await app.client.run({ type: "refresh" });
    expect(sockets).toHaveLength(2);
    const current = sockets[1];
    expect(old.readyState).toBe(3);
    expect(current.protocols.at(-1)).toBe("open");
    expect(app.client.confirm(input)).toBe(false);
    old.message({ type: "snapshot", generation: 1, snapshot });
    old.message({ type: "replaced" });
    old.close(4001);
    expect(app.state.board.snapshot).toBeNull();
    current.message({ type: "snapshot", generation: 2, snapshot });
    expect(app.state.board).toMatchObject({ connection: "connected", generation: 2, snapshot });
    expect(JSON.parse(storage.get("chinitsu:connection")!)).toMatchObject({ generation: 2 });
    expect(current.send).not.toHaveBeenCalled();
    app.reply({ room: starting });
    await app.client.run({ type: "refresh" });
    expect(sockets).toHaveLength(2);
    expect(app.state.preview).toBeNull();
    expect(
      app.requests.some(({ body }) =>
        ["preview", "join"].includes((body as { type: string }).type),
      ),
    ).toBe(false);
    app.client.dispose();
  },
);

it("T10/T11/T17 lobby recovery: a snapshot during refresh keeps the current socket", async () => {
  const app = await resume();
  const current = sockets[0];
  current.message({ type: "lobby", connectionId, room, generation: 1 });
  const reply = app.defer();
  const pending = app.client.run({ type: "refresh" });
  current.message({ type: "snapshot", generation: 1, snapshot });
  reply(Response.json({ room: { ...room, status: "starting" } }));
  await pending;
  expect(sockets).toHaveLength(1);
  expect(current.readyState).toBe(1);
  expect(app.state.board).toMatchObject({ connection: "connected", generation: 1, snapshot });
  expect(current.send).not.toHaveBeenCalled();
  app.client.dispose();
});

it("T10/T11/T17 lobby recovery: a new generation during refresh is not taken over", async () => {
  const app = await resume();
  const old = sockets[0];
  old.message({ type: "lobby", connectionId, room, generation: 1 });
  const reply = app.defer();
  const pending = app.client.run({ type: "refresh" });
  old.close();
  await vi.advanceTimersByTimeAsync(1000);
  const current = sockets[1];
  expect(current.protocols.at(-1)).toBe("g.1");
  current.message({ type: "lobby", generation: 2, connectionId: crypto.randomUUID(), room });
  reply(Response.json({ room: { ...room, status: "starting" } }));
  await pending;
  expect(sockets).toHaveLength(2);
  expect(current.readyState).toBe(1);
  current.message({ type: "snapshot", generation: 2, snapshot });
  expect(app.state.board).toMatchObject({ connection: "connected", generation: 2, snapshot });
  expect(current.send).not.toHaveBeenCalled();
  app.client.dispose();
});

it.each(["replaced", "4001", "1008"] as const)(
  "T10/T11/T17 lobby recovery: %s during refresh does not take the seat",
  async (reason) => {
    const app = await resume();
    const old = sockets[0];
    old.message({ type: "lobby", connectionId, room, generation: 1 });
    const reply = app.defer();
    const pending = app.client.run({ type: "refresh" });
    if (reason === "replaced") old.message({ type: "replaced" });
    else old.close(Number(reason));
    reply(Response.json({ room: { ...room, status: "starting" } }));
    await pending;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
    expect(old.send).not.toHaveBeenCalled();
    expect(app.client.confirm(input)).toBe(false);
    app.client.dispose();
  },
);

it.each([0, 1])(
  "T17 recovery: refreshes a socket without a first frame (readyState %i)",
  async (readyState) => {
    const app = await resume();
    const old = sockets[0];
    old.readyState = readyState;
    app.reply({ room });
    await app.client.run({ type: "refresh" });
    expect(sockets).toHaveLength(2);
    expect(sockets[1].protocols.at(-1)).toBe("open");
    old.close(4001);
    sockets[1].message({ type: "snapshot", generation: 1, snapshot });
    expect(app.state.board.connection).toBe("connected");
    expect(app.client.confirm(input)).toBe(true);
    app.client.dispose();
  },
);

it.each(["discard", "surrender"] as const)(
  "T17 recovery: silent %s exposes a retryable manual update without replay",
  async (action) => {
    const app = await resume();
    const old = sockets[0];
    old.message({ type: "snapshot", generation: 4, snapshot });
    if (action === "discard") expect(app.client.confirm(input)).toBe(true);
    else expect(app.client.surrender({ matchId: "match", handId: "hand", version: 1 })).toBe(true);
    await vi.advanceTimersByTimeAsync(3999);
    expect(app.state.board).not.toHaveProperty("recoverable", true);
    await vi.advanceTimersByTimeAsync(1);
    expect(app.state.board).toMatchObject({ connection: "connected", recoverable: true });
    expect(sockets).toHaveLength(1);
    app.reply({}, 503);
    await app.client.run({ type: "refresh" });
    expect(app.state.board).toMatchObject({ recoverable: true });
    app.reply({ room: { ...room, status: "starting" } });
    await app.client.run({ type: "refresh" });
    expect(sockets).toHaveLength(2);
    const current = sockets[1];
    expect(current.protocols.at(-1)).toBe("open");
    expect(app.client.confirm({ ...input, operationId: "new" })).toBe(false);
    current.message({ type: "snapshot", generation: 4, snapshot });
    current.message({ type: "snapshot", generation: 5, snapshot: { ...snapshot, version: 0 } });
    current.message({
      type: "snapshot",
      generation: 5,
      snapshot: { ...snapshot, board: { ...snapshot.board, seat: "A" } },
    });
    expect(app.client.confirm({ ...input, operationId: "new" })).toBe(false);
    current.message({ type: "snapshot", generation: 5, snapshot });
    expect(current.send).not.toHaveBeenCalled();
    expect(app.client.confirm({ ...input, operationId: "new" })).toBe(true);
    expect(current.send).toHaveBeenCalledTimes(1);
    app.client.dispose();
  },
);

it.each(["held", "failed retry"] as const)(
  "T17 recovery: %s remains manually recoverable after same-receipt reconnect",
  async (failure) => {
    const app = await resume();
    const first = sockets[0];
    first.message({ type: "snapshot", generation: 4, snapshot });
    expect(app.client.confirm(input)).toBe(true);
    if (failure === "held") first.message({ type: "held" });
    first.close();
    await vi.advanceTimersByTimeAsync(1000);
    const second = sockets[1];
    if (failure === "failed retry")
      second.send.mockImplementationOnce(() => {
        throw new Error("send failed");
      });
    second.message({ type: "snapshot", generation: 5, snapshot });
    if (failure === "failed retry") {
      await vi.advanceTimersByTimeAsync(1000);
      sockets[2].message({ type: "snapshot", generation: 6, snapshot });
    }
    await vi.advanceTimersByTimeAsync(4000);
    const old = sockets.at(-1)!;
    expect(app.state.board).toMatchObject({ connection: "connected", recoverable: true });
    expect(app.client.confirm({ ...input, operationId: "new" })).toBe(false);
    app.reply({ room: { ...room, status: "starting" } });
    await app.client.run({ type: "refresh" });
    const current = sockets.at(-1)!;
    expect(current).not.toBe(old);
    expect(current.protocols.at(-1)).toBe("open");
    expect(app.client.confirm({ ...input, operationId: "new" })).toBe(false);
    old.close(4001);
    current.message({ type: "snapshot", generation: failure === "held" ? 6 : 7, snapshot });
    expect(current.send).not.toHaveBeenCalled();
    expect(app.client.confirm({ ...input, operationId: "new" })).toBe(true);
    app.client.dispose();
  },
);

it.each([
  { name: "held to connected after grace", before: ["held"], delay: 4000, after: ["snapshot"] },
  { name: "connected to held after grace", before: [], delay: 4000, after: ["held"] },
  { name: "held to connected before grace", before: ["held"], delay: 0, after: ["snapshot"] },
  { name: "connected before grace", before: [], delay: 0, after: [] },
  {
    name: "repeated transitions and duplicate notifications",
    before: ["held"],
    delay: 3999,
    after: ["held", "snapshot", "snapshot", "held", "snapshot"],
  },
])(
  "T17 recovery: manual refresh retains the unresolved operation through $name",
  async (scenario) => {
    const app = await resume();
    const old = sockets[0];
    old.message({ type: "snapshot", generation: 4, snapshot });
    expect(app.client.confirm(input)).toBe(true);
    for (const type of scenario.before) old.message({ type });
    await vi.advanceTimersByTimeAsync(scenario.delay);
    const reply = app.defer();
    const refresh = app.client.run({ type: "refresh" });
    for (const type of scenario.after)
      old.message(type === "snapshot" ? { type, generation: 4, snapshot } : { type });
    await vi.advanceTimersByTimeAsync(1);
    expect(app.client.confirm({ ...input, operationId: "new" })).toBe(false);
    reply(Response.json({ room: { ...room, status: "starting" } }));
    await refresh;

    expect(sockets).toHaveLength(2);
    expect(old.readyState).toBe(3);
    expect(old.send.mock.calls).toEqual([[JSON.stringify(input)]]);
    const current = sockets[1];
    expect(current.protocols.at(-1)).toBe("open");
    current.message({ type: "snapshot", generation: 5, snapshot });
    expect(current.send).not.toHaveBeenCalled();
    expect(app.client.confirm({ ...input, operationId: "new" })).toBe(true);
    app.client.dispose();
  },
);

it.each([
  {
    name: "surrender held to connected after grace",
    discard: false,
    held: true,
    delay: 4000,
    after: ["snapshot"],
  },
  {
    name: "discard and surrender held to connected before grace",
    discard: true,
    held: true,
    delay: 0,
    after: ["snapshot"],
  },
  {
    name: "surrender connected to held after grace",
    discard: false,
    held: false,
    delay: 4000,
    after: ["held"],
  },
  {
    name: "discard and surrender connected to held after grace",
    discard: true,
    held: false,
    delay: 4000,
    after: ["held"],
  },
  {
    name: "abandoned discard after rejection and snapshot",
    discard: true,
    held: true,
    delay: 4000,
    after: ["rejected", "snapshot"],
  },
])("T17 recovery: manual refresh retains $name", async (scenario) => {
  const app = await resume();
  const old = sockets[0];
  old.message({ type: "snapshot", generation: 4, snapshot });
  if (scenario.discard) expect(app.client.confirm(input)).toBe(true);
  expect(app.client.surrender(snapshot)).toBe(true);
  if (scenario.held) old.message({ type: "held" });
  await vi.advanceTimersByTimeAsync(scenario.delay);
  const reply = app.defer();
  const refresh = app.client.run({ type: "refresh" });
  for (const type of scenario.after)
    old.message(type === "snapshot" ? { type, generation: 4, snapshot } : { type });
  reply(Response.json({ room: { ...room, status: "starting" } }));
  await refresh;

  expect(sockets).toHaveLength(2);
  expect(old.readyState).toBe(3);
  expect(old.send.mock.calls).toEqual([
    ...(scenario.discard ? [[JSON.stringify(input)]] : []),
    [JSON.stringify({ type: "surrender", matchId: "match", handId: "hand", version: 1 })],
  ]);
  const current = sockets[1];
  expect(current.protocols.at(-1)).toBe("open");
  current.message({ type: "snapshot", generation: 4, snapshot });
  expect(app.client.confirm({ ...input, operationId: "new" })).toBe(false);
  current.message({ type: "snapshot", generation: 5, snapshot });
  expect(current.send).not.toHaveBeenCalled();
  expect(app.client.confirm({ ...input, operationId: "new" })).toBe(true);
  expect(current.send).toHaveBeenCalledOnce();
  app.client.dispose();
});

it.each(["discard", "surrender", "discard and surrender", "held"] as const)(
  "T17 recovery: a lone rejection during a %s refresh permits the same manual update",
  async (action) => {
    const app = await resume();
    const old = sockets[0];
    old.message({ type: "snapshot", generation: 4, snapshot });
    if (action === "discard" || action === "discard and surrender")
      expect(app.client.confirm(input)).toBe(true);
    if (action === "surrender" || action === "discard and surrender")
      expect(app.client.surrender(snapshot)).toBe(true);
    old.message({ type: "held" });
    const reply = app.defer();
    const refresh = app.client.run({ type: "refresh" });
    old.message({ type: "rejected" });
    reply(Response.json({ room: { ...room, status: "starting" } }));
    await refresh;

    expect(sockets).toHaveLength(2);
    expect(old.readyState).toBe(3);
    const current = sockets[1];
    expect(current.protocols.at(-1)).toBe("open");
    current.message({ type: "snapshot", generation: 5, snapshot });
    expect(current.send).not.toHaveBeenCalled();
    expect(app.client.confirm({ ...input, operationId: "new" })).toBe(true);
    app.client.dispose();
  },
);

it("T17 recovery: a progressed surrender snapshot followed by held keeps the current socket", async () => {
  const app = await resume();
  const ws = sockets[0];
  ws.message({ type: "snapshot", generation: 4, snapshot });
  expect(app.client.surrender(snapshot)).toBe(true);
  ws.message({ type: "held" });
  const reply = app.defer();
  const refresh = app.client.run({ type: "refresh" });
  const next = { ...snapshot, version: 2, decision: { ...snapshot.decision!, receiptId: 2 } };
  ws.message({ type: "snapshot", generation: 4, snapshot: next });
  ws.message({ type: "held" });
  reply(Response.json({ room: { ...room, status: "starting" } }));
  await refresh;
  expect(sockets).toHaveLength(1);
  expect(ws.readyState).toBe(1);
  expect(app.state.board).toMatchObject({ connection: "held", snapshot: next });
  app.client.dispose();
});

it("T17 recovery: a late acknowledgement before unresolved surrender preserves the socket", async () => {
  const app = await resume();
  const ws = sockets[0];
  ws.message({ type: "snapshot", generation: 4, snapshot });
  expect(app.client.confirm(input)).toBe(true);
  expect(app.client.surrender(snapshot)).toBe(true);
  ws.message({ type: "held" });
  const reply = app.defer();
  const refresh = app.client.run({ type: "refresh" });
  const acknowledged = { ...snapshot, lastOperationId: input.operationId };
  ws.message({ type: "snapshot", generation: 4, snapshot: acknowledged });
  ws.message({ type: "held" });
  reply(Response.json({ room: { ...room, status: "starting" } }));
  await refresh;
  expect(sockets).toHaveLength(1);
  expect(ws.readyState).toBe(1);
  expect(app.state.board).toMatchObject({ connection: "held", snapshot: acknowledged });
  expect(ws.send).toHaveBeenCalledTimes(2);
  app.client.dispose();
});

it.each(["acknowledged", "next receipt", "rejected"] as const)(
  "T17 recovery: late %s followed by held does not revive an older refresh",
  async (resolution) => {
    const app = await resume();
    const ws = sockets[0];
    ws.message({ type: "snapshot", generation: 4, snapshot });
    expect(app.client.confirm(input)).toBe(true);
    ws.message({ type: "held" });
    await vi.advanceTimersByTimeAsync(4000);
    const reply = app.defer();
    const refresh = app.client.run({ type: "refresh" });
    if (resolution === "rejected") ws.message({ type: "rejected" });
    const next =
      resolution === "acknowledged"
        ? { ...snapshot, lastOperationId: input.operationId }
        : resolution === "next receipt"
          ? { ...snapshot, version: 2, decision: { ...snapshot.decision!, receiptId: 2 } }
          : snapshot;
    ws.message({ type: "snapshot", generation: 4, snapshot: next });
    ws.message({ type: "held" });
    reply(Response.json({ room: { ...room, status: "starting" } }));
    await refresh;
    expect(sockets).toHaveLength(1);
    expect(ws.readyState).toBe(1);
    expect(app.state.board).toMatchObject({ connection: "held", snapshot: next });
    expect(ws.send.mock.calls).toEqual([[JSON.stringify(input)]]);
    app.client.dispose();
  },
);

it.each(["held", "rejected"] as const)(
  "T17 recovery: a normal snapshot after %s is not undone by duplicate state changes",
  async (status) => {
    const app = await resume();
    const ws = sockets[0];
    ws.message({ type: "snapshot", generation: 4, snapshot });
    ws.message({ type: status });
    const reply = app.defer();
    const refresh = app.client.run({ type: "refresh" });
    ws.message({ type: "snapshot", generation: 4, snapshot });
    ws.message({ type: "held" });
    ws.message({ type: "snapshot", generation: 4, snapshot });
    ws.message({ type: status });
    reply(Response.json({ room: { ...room, status: "starting" } }));
    await refresh;
    expect(sockets).toHaveLength(1);
    expect(ws.readyState).toBe(1);
    expect(app.state.board.connection).toBe(status);
    app.client.dispose();
  },
);

it("T17 recovery: surrender accepted during an earlier refresh keeps the current socket", async () => {
  const app = await resume();
  const ws = sockets[0];
  ws.message({ type: "snapshot", generation: 4, snapshot });
  expect(app.client.confirm(input)).toBe(true);
  const reply = app.defer();
  const refresh = app.client.run({ type: "refresh" });
  expect(app.client.surrender(snapshot)).toBe(true);
  reply(Response.json({ room: { ...room, status: "starting" } }));
  await refresh;
  expect(sockets).toHaveLength(1);
  expect(ws.readyState).toBe(1);
  expect(ws.send.mock.calls).toEqual([
    [JSON.stringify(input)],
    [JSON.stringify({ type: "surrender", matchId: "match", handId: "hand", version: 1 })],
  ]);
  app.client.dispose();
});

it("T17 recovery: duplicate snapshots do not resolve an outstanding surrender", async () => {
  const app = await resume();
  const old = sockets[0];
  old.message({ type: "snapshot", generation: 4, snapshot });
  expect(app.client.surrender(snapshot)).toBe(true);
  await vi.advanceTimersByTimeAsync(4000);
  const reply = app.defer();
  const refresh = app.client.run({ type: "refresh" });
  old.message({ type: "snapshot", generation: 4, snapshot });
  old.message({ type: "snapshot", generation: 4, snapshot });
  reply(Response.json({ room: { ...room, status: "starting" } }));
  await refresh;
  expect(sockets).toHaveLength(2);
  expect(old.readyState).toBe(3);
  const current = sockets[1];
  current.message({ type: "snapshot", generation: 5, snapshot });
  expect(current.send).not.toHaveBeenCalled();
  expect(app.client.surrender(snapshot)).toBe(true);
  app.client.dispose();
});

it("T17 recovery: the board exposes the existing update button only during recovery", async () => {
  const app = await resume();
  const ws = sockets[0];
  ws.message({ type: "snapshot", generation: 4, snapshot });
  expect(app.client.confirm(input)).toBe(true);
  let view = app.state;
  vi.doMock("./client", () => ({
    guestBeta: false,
    createClient: (publish: (state: State) => void) => {
      publish(view);
      return {
        start: vi.fn(),
        dispose: vi.fn(),
        run: vi.fn(),
        confirm: vi.fn(),
        surrender: vi.fn(),
      };
    },
  }));
  try {
    const { default: App } = await import("./App");
    const html = () => renderToString(() => <App />);
    expect(html()).not.toContain("接続を更新");
    await vi.advanceTimersByTimeAsync(4000);
    view = app.state;
    expect(html()).toContain("接続を更新");
    view = { ...view, board: { ...view.board, resyncing: true, connection: "connecting" } };
    expect(html()).not.toContain('aria-label="対戦の終了"');
    ws.message({
      type: "snapshot",
      generation: 4,
      snapshot: { ...snapshot, lastOperationId: input.operationId },
    });
    view = app.state;
    expect(html()).not.toContain("接続を更新");
  } finally {
    vi.doUnmock("./client");
    vi.resetModules();
    app.client.dispose();
  }
});

it("T17 recovery: repeated snapshots do not postpone the grace, and acknowledgement cancels it", async () => {
  const app = await resume();
  const ws = sockets[0];
  ws.message({ type: "snapshot", generation: 4, snapshot });
  expect(app.client.confirm(input)).toBe(true);
  await vi.advanceTimersByTimeAsync(2500);
  ws.message({ type: "snapshot", generation: 4, snapshot });
  await vi.advanceTimersByTimeAsync(1500);
  expect(app.state.board).toMatchObject({ recoverable: true });
  ws.message({
    type: "snapshot",
    generation: 4,
    snapshot: { ...snapshot, lastOperationId: input.operationId },
  });
  expect(app.state.board).not.toHaveProperty("recoverable");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(app.state.board).not.toHaveProperty("recoverable");
  expect(sockets).toHaveLength(1);
  app.client.dispose();
});

it.each(["same receipt", "next receipt", "surrender", "held", "rejected", "refused"] as const)(
  "T17 recovery: an older refresh respects a newer %s",
  async (scenario) => {
    const app = await resume();
    const ws = sockets[0];
    const interval = {
      ...snapshot,
      mode: "deathmatch",
      handNumber: 1,
      board: {
        status: "draw_settled",
        seat: "B",
        dealer: "A",
        honba: 0,
        deposits: 0,
        wallRemaining: 0,
        players: { A: player, B: player },
        hands: { A: [1], B: [2] },
        outcome: {
          kind: "draw",
          declared: { A: false, B: false },
          offenders: [],
          delta: { A: 0, B: 0 },
        },
      },
      decision: {
        receiptId: 9,
        openedAt: 20,
        deadline: 20_020,
        phase: "interval",
        seat: "B",
        submitted: false,
        drawOfferedBy: null,
        canOfferDraw: true,
        canAcceptDraw: false,
      },
    } satisfies BoardSnapshot;
    const offer: ConfirmedInput = {
      ...input,
      receiptId: 9,
      operationId: "offer",
      action: { type: "offerDraw" },
      tileIds: [],
    };
    ws.message({ type: "snapshot", generation: 4, snapshot: interval });
    expect(app.client.confirm(offer)).toBe(true);
    if (scenario === "held" || scenario === "rejected") ws.message({ type: scenario });
    await vi.advanceTimersByTimeAsync(4000);
    const reply = app.defer();
    const refresh = app.client.run({ type: "refresh" });

    const acknowledged: BoardSnapshot = {
      ...interval,
      lastOperationId: offer.operationId,
      decision: { ...interval.decision!, canOfferDraw: false, drawOfferedBy: "B" },
    };
    const next: BoardSnapshot =
      scenario === "next receipt"
        ? {
            ...snapshot,
            handId: "next-hand",
            version: 2,
            decision: { ...snapshot.decision!, receiptId: 10 },
          }
        : scenario === "rejected" || scenario === "refused"
          ? interval
          : acknowledged;
    const operation: ConfirmedInput =
      scenario === "next receipt"
        ? { ...input, handId: "next-hand", version: 2, receiptId: 10, operationId: "next" }
        : { ...offer, operationId: "next", action: { type: "nextHand" } };
    const surrender = { matchId: next.matchId, handId: next.handId, version: next.version };
    ws.message({ type: "snapshot", generation: 4, snapshot: next });
    if (scenario === "refused") {
      expect(app.client.confirm(operation)).toBe(false);
      expect(app.client.surrender(surrender)).toBe(false);
    } else if (scenario === "surrender") expect(app.client.surrender(surrender)).toBe(true);
    else expect(app.client.confirm(operation)).toBe(true);
    if (scenario === "held" || scenario === "rejected") ws.message({ type: scenario });
    await vi.advanceTimersByTimeAsync(4500);
    reply(Response.json({ room: { ...room, status: "starting" } }));
    await refresh;

    if (scenario === "refused") {
      expect(sockets).toHaveLength(2);
      expect(ws.readyState).toBe(3);
      expect(sockets[1].protocols.at(-1)).toBe("open");
      sockets[1].message({ type: "snapshot", generation: 5, snapshot: interval });
      expect(sockets[1].send).not.toHaveBeenCalled();
      expect(app.client.confirm(operation)).toBe(true);
    } else {
      expect(sockets).toHaveLength(1);
      expect(ws.readyState).toBe(1);
      expect(app.state.board.connection).toBe(
        scenario === "held" || scenario === "rejected" ? scenario : "connected",
      );
      ws.close();
      await vi.advanceTimersByTimeAsync(1000);
      const second = sockets[1];
      expect(second.protocols.at(-1)).toBe("g.4");
      second.message({ type: "snapshot", generation: 5, snapshot: next });
      expect(second.send.mock.calls).toEqual(
        scenario === "same receipt" || scenario === "next receipt"
          ? [[JSON.stringify(operation)]]
          : [],
      );
      second.close();
      await vi.advanceTimersByTimeAsync(1000);
      expect(sockets[2].protocols.at(-1)).toBe("g.5");
      sockets[2].message({ type: "snapshot", generation: 6, snapshot: next });
      expect(sockets[2].send).not.toHaveBeenCalled();
    }
    app.client.dispose();
  },
);

it("T17 recovery: manual resynchronization does not accept a stale lobby over a board", async () => {
  const app = await resume();
  sockets[0].message({ type: "snapshot", generation: 4, snapshot });
  expect(app.client.confirm(input)).toBe(true);
  await vi.advanceTimersByTimeAsync(4000);
  const starting = { ...room, status: "starting" as const };
  app.reply({ room: starting });
  await app.client.run({ type: "refresh" });
  expect(sockets).toHaveLength(2);
  const current = sockets[1];
  current.message({ type: "lobby", generation: 5, room: starting, connectionId });
  expect(app.state.board.connection).toBe("connecting");
  expect(app.client.confirm({ ...input, operationId: "new" })).toBe(false);
  current.message({ type: "snapshot", generation: 5, snapshot });
  expect(app.state.board.connection).toBe("connected");
  expect(current.send).not.toHaveBeenCalled();
  app.client.dispose();
});

it("T17 recovery: a failed manual connection can be rechecked without replay", async () => {
  const app = await resume();
  sockets[0].message({ type: "snapshot", generation: 4, snapshot });
  expect(app.client.confirm(input)).toBe(true);
  await vi.advanceTimersByTimeAsync(4000);
  app.reply({ room: { ...room, status: "starting" } });
  await app.client.run({ type: "refresh" });
  expect(sockets).toHaveLength(2);
  sockets[1].close();
  await vi.advanceTimersByTimeAsync(2000);
  expect(sockets).toHaveLength(2);
  app.reply({ room: { ...room, status: "starting" } });
  await app.client.run({ type: "refresh" });
  expect(sockets).toHaveLength(3);
  expect(app.client.confirm({ ...input, operationId: "new" })).toBe(false);
  sockets[2].message({
    type: "snapshot",
    generation: 5,
    snapshot: { ...snapshot, lastOperationId: input.operationId },
  });
  expect(app.state.board.connection).toBe("connected");
  expect(app.client.confirm({ ...input, operationId: "new" })).toBe(false);
  expect(sockets[2].send).not.toHaveBeenCalled();
  app.client.dispose();
});

it("T17 recovery: a manual snapshot acknowledging the old receipt forbids a second operation", async () => {
  const app = await resume();
  sockets[0].message({ type: "snapshot", generation: 4, snapshot });
  expect(app.client.confirm(input)).toBe(true);
  await vi.advanceTimersByTimeAsync(4000);
  app.reply({ room: { ...room, status: "starting" } });
  await app.client.run({ type: "refresh" });
  expect(sockets).toHaveLength(2);
  const current = sockets[1];
  current.message({
    type: "snapshot",
    generation: 5,
    snapshot: { ...snapshot, lastOperationId: input.operationId },
  });
  expect(app.state.board.connection).toBe("connected");
  expect(app.client.confirm({ ...input, operationId: "new" })).toBe(false);
  expect(current.send).not.toHaveBeenCalled();
  app.client.dispose();
});

it.each([
  "paired rejection",
  "late acknowledgement",
  "new socket",
  "replacement",
  "close-4001",
] as const)(
  "T17 recovery: %s during HTTP refresh does not force another connection",
  async (event) => {
    const app = await resume();
    const first = sockets[0];
    first.message({ type: "snapshot", generation: 4, snapshot });
    expect(app.client.confirm(input)).toBe(true);
    if (event === "paired rejection") first.message({ type: "rejected" });
    else await vi.advanceTimersByTimeAsync(4000);
    const reply = app.defer();
    const refresh = app.client.run({ type: "refresh" });
    if (event === "paired rejection") first.message({ type: "snapshot", generation: 4, snapshot });
    else if (event === "late acknowledgement")
      first.message({
        type: "snapshot",
        generation: 4,
        snapshot: { ...snapshot, lastOperationId: input.operationId },
      });
    else if (event === "replacement") first.message({ type: "replaced" });
    else if (event === "close-4001") first.close(4001);
    else {
      first.close();
      await vi.advanceTimersByTimeAsync(1000);
      sockets[1].message({ type: "snapshot", generation: 5, snapshot });
    }
    reply(Response.json({ room: { ...room, status: "starting" } }));
    await refresh;
    expect(sockets).toHaveLength(event === "new socket" ? 2 : 1);
    expect(app.state.board.connection).toBe(
      event === "replacement" || event === "close-4001" ? "replaced" : "connected",
    );
    app.client.dispose();
  },
);

it("T22 新規受付の停止中は通信障害と区別し、準備失敗後も同じ待機室で再試行できる", async () => {
  const app = setup();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  app.reply({ error: "capacity" }, 503);
  await app.client.run({ type: "create" });
  expect(app.state.room).toBeNull();
  expect(app.state.error).toContain("部屋の作成");
  expect(sockets).toHaveLength(0);
  app.reply({ error: "request_failed" }, 503);
  await app.client.run({ type: "create" });
  expect(app.state.error).toContain("通信");
  app.reply({ room });
  await app.client.run({ type: "create" });
  sockets[0].message({ type: "lobby", connectionId, room, generation: 2 });
  app.reply({ error: "capacity" }, 503);
  await app.client.run({ type: "ready" });
  expect(app.state.error).toContain("対戦の開始");
  expect(app.state.room).toEqual(room);
  expect(app.state.busy).toBe(false);
  const count = app.requests.length;
  app.reply({ room });
  await app.client.run({ type: "ready" });
  expect(app.requests).toHaveLength(count + 1);
  expect(app.requests.at(-1)?.body).toMatchObject({ type: "ready", connectionId });
  expect(app.state.error).toBe("");
});

it("待機室の再接続後は新しい接続IDを受け取るまで準備できない", async () => {
  const app = await resume();
  const old = sockets[0];
  old.message({ type: "lobby", connectionId, room, generation: 2 });
  old.close();
  vi.runAllTimers();
  const count = app.requests.length;
  const current = sockets[1];
  current.message({ type: "lobby", room, generation: 3 });
  await app.client.run({ type: "ready" });
  expect(app.requests).toHaveLength(count);
  expect(current.readyState).toBe(3);
  app.reply({ room });
  await app.client.run({ type: "refresh" });
  const replacement = crypto.randomUUID();
  sockets[2].message({ type: "lobby", connectionId: replacement, room, generation: 4 });
  old.message({ type: "lobby", connectionId, room, generation: 2 });
  app.reply({ room });
  await app.client.run({ type: "ready" });
  expect(app.requests.at(-1)?.body).toMatchObject({ type: "ready", connectionId: replacement });
});

it("準備の応答が遅れても局面を戻さず、双方切断の無効試合後は復帰しない", async () => {
  const app = await resume();
  const ws = sockets[0];
  ws.message({ type: "lobby", room, generation: 1, connectionId });
  const send = app.defer();
  const ready = app.client.run({ type: "ready" });
  expect(app.requests.at(-1)?.body).toEqual({
    type: "ready",
    connectionId,
    roomId: room.roomId,
    revision: 1,
    sessionId: session.sessionId,
  });
  ws.message({ type: "snapshot", generation: 1, snapshot });
  send(Response.json({ room }));
  await ready;
  expect(app.state.room?.status).toBe("starting");
  ws.message({ type: "ended", result: { kind: "invalid", reason: "bothMissing", at: 10_000 } });
  expect(app.state.ended).toContain("無効試合");
  expect(app.state.ended).toContain("切断");
  expect(app.client.confirm(input)).toBe(false);
  ws.close();
  vi.runAllTimers();
  expect(sockets).toHaveLength(1);
});

it("対局が始まったら待機中の操作を打ち切り、失敗応答で局面や案内を戻さない", async () => {
  const app = await resume();
  sockets[0].message({ type: "lobby", room, generation: 1, connectionId });
  const send = app.defer();
  const pending = app.client.run({ type: "leave" });
  sockets[0].message({ type: "snapshot", generation: 1, snapshot });
  expect(app.state.busy).toBe(false);
  send(Response.json({}, { status: 409 }));
  await pending;
  expect(app.state.error).toBe("");
  expect(app.state.board.snapshot).toEqual(snapshot);
});

it("交代通知の後に更新応答が届いても現在の端末を奪い返さない", async () => {
  const app = await resume();
  sockets[0].message({ type: "snapshot", generation: 1, snapshot });
  const send = app.defer();
  const pending = app.client.run({ type: "refresh" });
  sockets[0].message({ type: "replaced" });
  send(Response.json({ room: { ...room, status: "starting" } }));
  await pending;
  vi.runAllTimers();
  expect(app.state.board.connection).toBe("replaced");
  expect(app.client.confirm(input)).toBe(false);
  expect(sockets).toHaveLength(1);
});

it("未登録ならゲスト登録後にURL招待を確認し、取り消し後は参加しない", async () => {
  const app = setup(`#invite=${token}`);
  app.reply({}, 401);
  await app.client.start();
  expect(app.state.error).toBe("");
  expect(app.state.session).toBeNull();
  app.reply(session, 201);
  app.reply({ preview });
  await app.client.run({ type: "guest", nickname: session.nickname });
  expect(app.requests.slice(1).map((r) => r.body)).toEqual([
    { type: "guest", nickname: session.nickname },
    { type: "preview", sessionId: session.sessionId, invite: { token } },
  ]);
  await app.client.run({ type: "cancelPreview" });
  await app.client.run({ type: "join" });
  expect(app.state.preview).toBeNull();
  expect(app.requests).toHaveLength(3);
});

it("先頭ゼロのコードと確認した部屋IDを渡し、競合時は再参加せず更新で予約を照合する", async () => {
  const app = setup();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  app.reply({ preview });
  await app.client.run({ type: "preview", code: "001234" });
  app.reply({}, 409);
  await app.client.run({ type: "join" });
  expect(app.state.error).toContain("更新");
  expect(app.state.preview).toBeNull();
  await app.client.run({ type: "join" });
  expect(sockets).toHaveLength(0);
  const { sessionId } = session;
  const invite = { code: "001234" };
  expect(app.requests.slice(2).map((r) => r.body)).toEqual([
    { type: "preview", sessionId, invite },
    { type: "join", sessionId, invite, roomId: room.roomId },
  ]);
  app.reply({ room });
  await app.client.run({ type: "refresh" });
  expect(app.state.room).toEqual(room);
  expect(sockets).toHaveLength(1);
});

it("待機室の再読込では部屋主にコードだけを戻し、接続を引き継がれたら消す", async () => {
  const app = setup();
  const host = { ...room, seat: "A" };
  const code = "001234";
  app.reply(session);
  app.reply({ room: host, invitation: { code } });
  await app.client.start();
  expect(app.state.invitation).toEqual({ code });
  sockets[0].message({ type: "lobby", connectionId, room: host, generation: 1 });
  expect(app.state.invitation).toEqual({ code });
  sockets[0].message({ type: "replaced" });
  expect(app.state.invitation).toBeNull();
});

it("更新では別卓にURLを持ち越さず、応答に紛れたトークンや不正なコードも使わない", async () => {
  const app = setup();
  const host = { ...room, seat: "A" };
  const code = "001234";
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  app.reply({ room: host, invitation: { code, token } });
  await app.client.run({ type: "create" });
  app.reply({ room: host, invitation: { code } });
  await app.client.run({ type: "refresh" });
  expect(app.state.invitation).toEqual({ code, token });
  const other = { ...host, roomId: crypto.randomUUID() };
  app.reply({ room: other, invitation: { code, token } });
  await app.client.run({ type: "refresh" });
  expect(app.state.invitation).toEqual({ code });
  app.reply({ room: other, invitation: { code: "12345" } });
  await app.client.run({ type: "refresh" });
  expect(app.state.invitation).toBeNull();
});

it.each([room, { ...room, seat: "A", status: "starting" }])(
  "参加者や開始後の復帰では招待を表示しない（$seat・$status）",
  async (view) => {
    const app = setup();
    app.reply(session);
    app.reply({ room: view, invitation: { code: "001234" } });
    await app.client.start();
    expect(app.state.invitation).toBeNull();
  },
);

it("作成者の招待は待機中だけ保ち、削除の通知を遅いHTTP応答で覆さない", async () => {
  vi.useFakeTimers();
  const app = setup();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  const host = { ...room, seat: "A" };
  const invitation = { token, code: "000001" };
  app.reply({ room: host, invitation });
  await app.client.run({ type: "create" });
  const ws = sockets[0];
  ws.message({ type: "lobby", connectionId, room: host, generation: 1 });
  expect(app.state.invitation).toEqual(invitation);
  const send = app.defer();
  const pending = app.client.run({ type: "refresh" });
  ws.message({
    type: "lobby",
    connectionId,
    generation: 1,
    room: { ...host, status: "deleted", revision: 2 },
  });
  expect(app.state.invitation).toBeNull();
  expect(app.state.busy).toBe(false);
  app.reply({ room: { ...host, roomId: crypto.randomUUID() }, invitation });
  await app.client.run({ type: "create" });
  const current = app.state;
  send(Response.json({ room: host, invitation: { code: invitation.code } }));
  await pending;
  vi.runAllTimers();
  expect(sockets).toHaveLength(2);
  expect(app.state).toBe(current);
});

it("同じ版の古い準備情報を捨て、退出のHTTP応答より先に届いた失効を処理する", async () => {
  const app = await resume();
  const ws = sockets[0];
  ws.message({ type: "lobby", generation: 1, connectionId, room });
  const send = app.defer();
  const pending = app.client.run({ type: "refresh" });
  ws.message({
    type: "lobby",
    generation: 1,
    connectionId,
    room: { ...room, ready: { A: true, B: false } },
  });
  send(Response.json({ room }));
  await pending;
  expect(app.state.room?.ready.A).toBe(true);
  app.reply({ room: null });
  const leaving = app.client.run({ type: "leave" });
  ws.message({ type: "replaced" });
  await leaving;
  expect(app.requests.at(-1)?.body).toEqual({
    type: "leave",
    connectionId,
    revision: 1,
    roomId: room.roomId,
    sessionId: session.sessionId,
  });
  expect(app.state.room).toBeNull();
  expect(app.state.error).toBe("");
  vi.runAllTimers();
  expect(sockets).toHaveLength(1);
});

it("復帰時の拒否は古い世代を再利用せず明示更新でのみ再開する", async () => {
  const app = await resume();
  sockets[0].message({ type: "snapshot", generation: 4, snapshot });
  sockets[0].close();
  vi.runAllTimers();
  sockets[1].message({ type: "rejected" });
  sockets[1].close();
  vi.runAllTimers();
  expect(sockets).toHaveLength(2);
  app.reply({ room: { ...room, status: "starting" } });
  await app.client.run({ type: "refresh" });
  sockets[2].message({ type: "snapshot", generation: 8, snapshot });
  expect(app.state.board.connection).toBe("connected");
});

it("通信失敗・回数制限では秘密を含む応答を画面に出さず、認証失効時には接続を破棄する", async () => {
  const app = await resume();
  sockets[0].message({ type: "lobby", connectionId, generation: 4, room });
  for (const status of [0, 429, 401]) {
    if (status) app.reply({ error: token }, status);
    await app.client.run({ type: "refresh" });
    expect(app.state.error).not.toBe("");
    expect(app.state.error).not.toContain(token);
    expect(app.state.busy).toBe(false);
  }
  vi.runAllTimers();
  expect(app.state.session).toBeNull();
  expect(app.state.room).toBeNull();
  expect(sockets[0].readyState).toBe(3);
  expect(sockets).toHaveLength(1);
});

const result = {
  kind: "surrender",
  loser: "B",
  at: 60_000,
  points: { A: 120_000, B: 80_000 },
  wins: { A: 2, B: 1 },
  chombos: { A: 0, B: 1 },
  durationMs: 55_000,
} as const;

const offer = (status: string, remaining = 60_000) => ({
  serverNow: 10_000,
  rematch: { status, roomId: room.roomId, mode: room.mode, expiresAt: 10_000 + remaining },
});
const nextRoom = {
  ...room,
  roomId: crypto.randomUUID(),
  status: "starting",
  ready: { A: true, B: true },
};
const startedRematch = {
  serverNow: 20_000,
  rematch: { status: "started", roomId: nextRoom.roomId },
  room: nextRoom,
};

it("T10 再戦は戦績反映後だけ照会し、本人同意の応答消失後は同意を再送せず新卓へ接続する", async () => {
  const app = await resume();
  const ws = sockets[0];
  ws.message({ type: "pending", result });
  expect(app.requests).toHaveLength(2);
  app.reply(offer("offered"));
  ws.message({ type: "ended", result });
  await vi.advanceTimersByTimeAsync(0);
  expect(app.state.rematch?.status).toBe("offered");
  expect(app.state.rematch?.deadline).toBe(Date.now() + 60_000);
  app.reply({}, 503);
  await app.client.rematch("accept");
  expect(app.state.finished?.result).toEqual(result);
  app.reply(startedRematch);
  await vi.advanceTimersByTimeAsync(2000);
  expect(app.requests.slice(2)).toEqual(
    ["status", "accept", "status"].map((choice) => ({
      path: "/api/room",
      body: { type: "rematch", sessionId: session.sessionId, roomId: room.roomId, choice },
    })),
  );
  expect(app.state.room?.roomId).toBe(nextRoom.roomId);
  expect(app.state.finished).toBeNull();
  expect(app.state.rematch).toBeNull();
  expect(sockets[1].protocols.slice(-2)).toEqual([`r.${nextRoom.roomId}`, "first"]);
  sockets[1].message({ type: "replaced" });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(sockets).toHaveLength(2);
  app.client.dispose();
});

async function recorded(status = "open", remaining = 60_000) {
  vi.useFakeTimers();
  const app = setup();
  app.reply(session);
  app.reply({ room: null, finished: { roomId: room.roomId, seat: "B", result } });
  app.reply(offer(status, remaining));
  await app.client.start();
  await vi.advanceTimersByTimeAsync(0);
  return app;
}

it("T10 再読込で相手待ちを引き継ぎ、残り1秒の最終照会で成立した卓に移る", async () => {
  const app = await recorded("waiting", 1000);
  expect(app.state.rematch?.status).toBe("waiting");
  await app.client.rematch("accept");
  await vi.advanceTimersByTimeAsync(999);
  expect(app.requests).toHaveLength(3);
  app.reply(startedRematch);
  await vi.advanceTimersByTimeAsync(1);
  expect(app.requests.at(-1)?.body).toMatchObject({ choice: "status" });
  expect(sockets).toHaveLength(1);
  expect(app.state.room?.roomId).toBe(nextRoom.roomId);
  app.client.dispose();
});

it("T10/T22 期限直前に受け付けた同意が最終照会より後に確定しても見逃さない", async () => {
  const app = await recorded("waiting", 1000);
  app.reply({ rematch: { status: "expired" }, serverNow: 11_000 });
  app.reply(startedRematch);
  await vi.advanceTimersByTimeAsync(3500);
  expect(app.state.room?.roomId).toBe(nextRoom.roomId);
  expect(sockets).toHaveLength(1);
  app.client.dispose();
});

it.each(["自動照会", "手動更新", "ロビー復帰"])(
  "T10/T22 期限の最終照会が503でも%sで期限直前に受理済みの成立を見逃さない",
  async (path) => {
    const app = await recorded("waiting", 1000);
    app.reply({}, 503);
    await vi.advanceTimersByTimeAsync(1000);
    expect(app.state.rematch?.status).toBe("unavailable");
    const expired = { rematch: { status: "expired" }, serverNow: 11_100 };
    app.reply(expired);
    if (path === "手動更新") await app.client.rematch("status");
    else if (path === "ロビー復帰") await app.client.dismissResult();
    else await vi.advanceTimersByTimeAsync(1000);
    expect(app.state.finished?.status).toBe("recorded");
    expect(app.state.rematch?.status).toBe("checking");
    app.reply(expired);
    app.reply(startedRematch);
    await vi.advanceTimersByTimeAsync(4100);
    expect(app.state.room?.roomId).toBe(nextRoom.roomId);
    expect(sockets).toHaveLength(1);
    app.client.dispose();
  },
);

it("T10 結果の再読み込み直後に同意が処理中なら、最初の照会が期限切れでも成立を確認する", async () => {
  vi.useFakeTimers();
  const app = setup();
  app.reply(session);
  app.reply({ room: null, finished: { roomId: room.roomId, seat: "B", result } });
  app.reply({ rematch: { status: "expired" }, serverNow: 70_000 });
  app.reply(startedRematch);
  await app.client.start();
  await vi.advanceTimersByTimeAsync(2100);
  expect(app.state.room?.roomId).toBe(nextRoom.roomId);
  app.client.dispose();
});

it("T10 期限後の照会は同意を延長せず、未成立なら保留したロビー復帰を完了する", async () => {
  const app = await recorded("waiting", 1000);
  for (let i = 0; i < 8; i++) app.reply({ rematch: { status: "expired" }, serverNow: 11_000 });
  await vi.advanceTimersByTimeAsync(1000);
  await app.client.dismissResult();
  expect(app.state.rematch?.returning).toBe(true);
  await app.client.rematch("accept");
  expect(app.state.finished).not.toBeNull();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(app.state.finished).toBeNull();
  expect(app.state.rematch).toBeNull();
  expect(app.requests.every(({ body }) => (body as { choice?: string }).choice !== "accept")).toBe(
    true,
  );
  expect(sockets).toHaveLength(0);
});

it("T22 頻度制限の案内は自動照会では消さず、次の本人操作で解除する", async () => {
  const app = await recorded();
  app.reply({}, 429);
  await app.client.rematch("accept");
  app.reply(offer("open"));
  await vi.advanceTimersByTimeAsync(1000);
  expect(app.state.error).toContain("少し待って");
  app.reply(offer("open"));
  await app.client.rematch("status");
  expect(app.state.error).toBe("");
  app.reply(offer("waiting"));
  await app.client.rematch("accept");
  expect(app.state.error).toBe("");
  app.client.dispose();
});

it("T10 同意を連打しても1度だけ送り、辞退とロビー復帰はサーバー確定まで待つ", async () => {
  const app = await recorded();
  const accepted = app.defer();
  const first = app.client.rematch("accept");
  await app.client.rematch("accept");
  await app.client.dismissResult();
  expect(app.state.busy).toBe(true);
  expect(app.requests).toHaveLength(4);
  accepted(Response.json(offer("waiting")));
  await first;
  const stale = app.defer();
  await vi.advanceTimersByTimeAsync(2000);
  const declined = app.defer();
  const back = app.client.dismissResult();
  expect(app.requests.at(-1)?.body).toMatchObject({ choice: "decline", roomId: room.roomId });
  expect(app.state.finished?.result).toEqual(result);
  await app.client.run({ type: "create" });
  expect(app.requests).toHaveLength(6);
  declined(Response.json({ rematch: { status: "closed" }, serverNow: 13_000 }));
  await back;
  stale(Response.json(startedRematch));
  await vi.advanceTimersByTimeAsync(65_000);
  expect(app.state.finished).toBeNull();
  expect(app.state.rematch).toBeNull();
  expect(sockets).toHaveLength(0);
  expect(app.requests).toHaveLength(6);
});

it("T10 成立がロビー復帰より先なら結果を閉じて再戦へ移り、先に接続した別タブは奪わない", async () => {
  const app = await recorded("waiting");
  app.reply(startedRematch);
  await app.client.dismissResult();
  expect(app.state.room?.roomId).toBe(nextRoom.roomId);
  sockets[0].close();
  await vi.advanceTimersByTimeAsync(1000);
  expect(sockets[1].protocols.at(-1)).toBe("first");
  sockets[1].close(4001);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(sockets).toHaveLength(2);
  expect(app.state.board.connection).toBe("replaced");
  app.client.dispose();
});

it.each(["pending", "held"])(
  "T17 再戦直後の%sで切断したら戦績反映待ちだけ再試行する",
  async (type) => {
    const app = await recorded("offered");
    app.reply(startedRematch);
    await app.client.rematch("accept");
    sockets[0].message(type === "pending" ? { type, result } : { type });
    sockets[0].close();
    await vi.advanceTimersByTimeAsync(5000);
    if (type === "pending") {
      expect(app.state.finished?.status).toBe("pending");
      expect(sockets.map((ws) => ws.protocols.at(-1))).toEqual(["first", "first"]);
    } else {
      expect(app.state.board.connection).toBe("held");
      expect(sockets).toHaveLength(1);
    }
    app.client.dispose();
  },
);

it("T17 最初の再戦接続を確認できない場合、初回専用の再試行を打ち切り明示更新を待つ", async () => {
  const app = await recorded("offered");
  app.reply(startedRematch);
  await app.client.rematch("accept");
  for (let i = 0; i < 3; i++) {
    expect(sockets[i].protocols.at(-1)).toBe("first");
    sockets[i].close();
    await vi.advanceTimersByTimeAsync(1000);
  }
  await vi.advanceTimersByTimeAsync(30_000);
  expect(sockets).toHaveLength(3);
  expect(app.state.error).not.toBe("");
  app.reply({ room: nextRoom });
  await app.client.run({ type: "refresh" });
  expect(sockets[3].protocols.at(-1)).toBe("open");
  app.client.dispose();
});

it("T10 反映が遅れて結果の閲覧期限を過ぎても再戦受付だけを表示し、辞退後にロビーへ戻れる", async () => {
  const app = await resume();
  sockets[0].message({ type: "pending", result });
  app.reply({ room: null, finished: null, released: true, ...offer("offered") });
  await app.client.run({ type: "refresh" });
  expect(app.state.finished).toBeNull();
  expect(app.state.rematch?.status).toBe("offered");
  app.reply({ rematch: { status: "closed" }, serverNow: 10_000 });
  await app.client.rematch("decline");
  expect(app.state.rematch?.status).toBe("closed");
  await app.client.dismissResult();
  expect(app.state.rematch).toBeNull();
  expect(app.requests.at(-1)?.body).toMatchObject({ choice: "decline" });
});

it("T10 席なし更新と再戦の成立が競合したら更新だけを1回やり直す", async () => {
  const app = setup();
  app.reply(session);
  app.reply({}, 409);
  app.reply({ room: nextRoom });
  await app.client.start();
  expect(app.requests[2]).toEqual(app.requests[1]);
  expect(sockets[0].protocols.at(-1)).toBe("first");
  expect(app.state.room?.roomId).toBe(nextRoom.roomId);
  app.client.dispose();
});

it("T22 枠不足と期限切れは区別し、受付終了後は同意も定期照会も送らない", async () => {
  const app = await recorded();
  app.reply({ rematch: { status: "capacity" }, serverNow: 11_000 });
  await app.client.rematch("accept");
  expect(app.state.rematch?.status).toBe("capacity");
  app.reply({ rematch: { status: "expired" }, serverNow: 70_000 });
  await app.client.rematch("status");
  expect(app.state.rematch?.status).toBe("expired");
  await app.client.rematch("accept");
  await vi.advanceTimersByTimeAsync(65_000);
  expect(app.requests).toHaveLength(5);
  expect(app.state.finished?.result).toEqual(result);
  app.client.dispose();
});

it("T10/T17 別卓・別席・別形式・偽の成立応答は拒否し、失効時には照会を止める", async () => {
  const app = await recorded("waiting");
  for (const data of [
    { ...startedRematch, room },
    { ...startedRematch, room: { ...nextRoom, seat: "A" } },
    { ...startedRematch, room: { ...nextRoom, mode: "half" } },
    { ...startedRematch, room: { ...nextRoom, status: "waiting" } },
    {
      ...startedRematch,
      room: { ...nextRoom, roomId: room.roomId },
      rematch: { status: "started", roomId: room.roomId },
    },
    { ...offer("offered"), rematch: { ...offer("offered").rematch, roomId: nextRoom.roomId } },
    offer("open", 60_001),
  ]) {
    app.reply(data);
    await app.client.rematch("status");
    expect(app.state.rematch?.status).toBe("unavailable");
    expect(app.state.finished?.result).toEqual(result);
  }
  expect(sockets).toHaveLength(0);
  app.reply({}, 401);
  await vi.advanceTimersByTimeAsync(1000);
  expect(app.state.session).toBeNull();
  expect(app.state.finished).toBeNull();
  const count = app.requests.length;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(app.requests).toHaveLength(count);
});

it("降参は現局面で一度だけ送り、復帰時には再送しない", async () => {
  const app = await resume();
  const command = { matchId: snapshot.matchId, handId: snapshot.handId, version: snapshot.version };
  expect(app.client.surrender(command)).toBe(false);
  sockets[0].message({ type: "snapshot", generation: 1, snapshot });
  expect(app.client.surrender(command)).toBe(true);
  expect(app.client.surrender(command)).toBe(false);
  expect(sockets[0].send.mock.calls).toEqual([[JSON.stringify({ type: "surrender", ...command })]]);
  sockets[0].close();
  vi.runAllTimers();
  sockets[1].message({ type: "snapshot", generation: 2, snapshot });
  expect(sockets[1].send).not.toHaveBeenCalled();
});

it.each(
  (["discard", "surrender", "discard and surrender"] as const).flatMap((action) =>
    (["refresh", "requestDeletion"] as const).map((operation) => ({ action, operation })),
  ),
)(
  "T20 pending stops the board recovery timer before $operation errors ($action)",
  async ({ action, operation }) => {
    const app = await resume();
    const ws = sockets[0];
    ws.message({ type: "snapshot", generation: 4, snapshot });
    if (action !== "surrender") expect(app.client.confirm(input)).toBe(true);
    if (action !== "discard") expect(app.client.surrender(snapshot)).toBe(true);
    await vi.advanceTimersByTimeAsync(250);
    ws.message({ type: "pending", result });
    ws.message({ type: "pending", result });
    expect(app.state.finished?.status).toBe("pending");
    expect(app.client.confirm(input)).toBe(false);
    expect(app.client.surrender(snapshot)).toBe(false);
    await vi.advanceTimersByTimeAsync(3600);
    app.reply({}, operation === "refresh" ? 503 : 409);
    await app.client.run({ type: operation });
    const error =
      operation === "refresh"
        ? "通信できませんでした。接続を確認して更新してください。"
        : "状況を更新してください。戦績に反映済みの場合はロビーの設定から削除できます。";
    expect(app.state.error).toBe(error);
    await vi.advanceTimersByTimeAsync(150);
    expect(app.state.error).toBe(error);
    expect(app.state.board).not.toHaveProperty("recoverable");
    expect(ws.send).toHaveBeenCalledTimes(action === "discard and surrender" ? 2 : 1);
    expect(app.requests).toHaveLength(3);
    app.client.dispose();
  },
);

it.each(["discard", "surrender", "discard and surrender"] as const)(
  "T20 pending clears already recoverable %s and does not replay it after reconnect",
  async (action) => {
    const app = await resume();
    const ws = sockets[0];
    ws.message({ type: "snapshot", generation: 4, snapshot });
    if (action !== "surrender") expect(app.client.confirm(input)).toBe(true);
    if (action !== "discard") expect(app.client.surrender(snapshot)).toBe(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(app.state.board).toMatchObject({ recoverable: true });
    ws.message({ type: "pending", result });
    expect(app.state.finished?.status).toBe("pending");
    expect(app.state.board).not.toHaveProperty("recoverable");
    ws.message({ type: "pending", result });
    expect(app.client.confirm(input)).toBe(false);
    expect(app.client.surrender(snapshot)).toBe(false);
    ws.close();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(2);
    sockets[1].message({ type: "snapshot", generation: 5, snapshot });
    expect(sockets[1].send).not.toHaveBeenCalled();
    expect(app.state.finished?.status).toBe("pending");
    expect(app.state.board).not.toHaveProperty("recoverable");
    app.client.dispose();
  },
);

it("戦績保留中は結果を保ち次戦を禁止し、同じ接続で反映完了を受け取る", async () => {
  const app = await resume();
  const ws = sockets[0];
  ws.message({ type: "snapshot", generation: 1, snapshot });
  expect(app.client.confirm(input)).toBe(true);
  ws.message({ type: "pending", result });
  expect(app.state.finished).toEqual({ seat: "B", result, status: "pending" });
  expect(ws.readyState).toBe(1);
  const count = app.requests.length;
  await app.client.run({ type: "create" });
  await app.client.run({ type: "preview", code: "001234" });
  expect(app.requests).toHaveLength(count);
  expect(app.client.confirm(input)).toBe(false);
  ws.message({ type: "ended", result });
  expect(app.state.finished).toEqual({ seat: "B", result, status: "recorded" });
  expect(app.state.room).toBeNull();
  expect(ws.readyState).toBe(3);
  app.reply({ rematch: { status: "closed" }, serverNow: 20_000 });
  await app.client.dismissResult();
  app.reply({ room: { ...room, seat: "A" } });
  await app.client.run({ type: "create" });
  expect(app.state.room?.seat).toBe("A");
  expect(app.state.finished).toBeNull();
});

it("T21 反映待ちの本人だけが申請し、旧接続の失効がHTTPより先でも受付結果を表示する", async () => {
  const app = await resume();
  const ws = sockets[0];
  await app.client.run({ type: "requestDeletion" });
  expect(app.requests).toHaveLength(2);
  ws.message({ type: "pending", result });
  const send = app.defer();
  const pending = app.client.run({ type: "requestDeletion" });
  ws.message({ type: "pending", result });
  await app.client.run({ type: "requestDeletion" });
  expect(app.requests.slice(2)).toEqual([
    {
      path: "/api/deletion",
      body: { sessionId: session.sessionId, roomId: room.roomId, confirmed: true },
    },
  ]);
  ws.message({ type: "replaced" });
  send(Response.json({ pending: true }, { status: 202 }));
  await pending;
  vi.runAllTimers();
  expect(sockets).toHaveLength(1);
  expect(app.state.session).toBeNull();
  expect(app.state.finished).toBeNull();
  expect(app.state.ended).toContain("申請を受け付けました");
  expect(app.state.error).toBe("");
});

it("T21 申請前に反映が終われば再認証を続けず、別の席や未着席の削除に切り替えない", async () => {
  const app = setup();
  const credentials = virtualBrowser();
  app.reply({ ...session, registered: true });
  app.reply({ room });
  await app.client.start();
  const ws = sockets[0];
  ws.message({ type: "pending", result });
  const send = app.defer();
  const pending = app.client.run({ type: "requestDeletion" });
  expect(app.requests.at(-1)).toEqual({
    path: "/api/deletion",
    body: { sessionId: session.sessionId, roomId: room.roomId },
  });
  ws.message({ type: "ended", result });
  send(Response.json({ challenge: "late" }));
  await pending;
  expect(credentials.get).not.toHaveBeenCalled();
  expect(app.state.finished?.status).toBe("recorded");
  expect(app.state.session?.registered).toBe(true);
  expect(app.requests.slice(3)).toEqual([
    {
      path: "/api/room",
      body: {
        type: "rematch",
        choice: "status",
        roomId: room.roomId,
        sessionId: session.sessionId,
      },
    },
  ]);
  app.client.dispose();
});

it("T21 登録済みの退会申請を中止した後も同じ結果から本人確認をやり直せる", async () => {
  const app = setup();
  const credentials = virtualBrowser();
  app.reply({ ...session, registered: true });
  app.reply({ room });
  await app.client.start();
  sockets[0].message({ type: "pending", result });
  credentials.get.mockRejectedValueOnce(new Error("private"));
  app.reply({ challenge: "cancel" });
  await app.client.run({ type: "requestDeletion" });
  expect(app.state.error).not.toContain("private");
  expect(app.state.finished?.status).toBe("pending");
  expect(app.state.busy).toBe(false);
  app.reply({ challenge: "retry" });
  app.reply({ pending: true }, 202);
  await app.client.run({ type: "requestDeletion" });
  const start = {
    path: "/api/deletion",
    body: { sessionId: session.sessionId, roomId: room.roomId },
  };
  expect(app.requests.slice(2)).toEqual([
    start,
    start,
    {
      path: start.path,
      body: { ...start.body, challenge: "retry", response: { type: "public-key" } },
    },
  ]);
  expect(app.state.ended).toContain("申請を受け付けました");
  expect(app.state.session).toBeNull();
  expect(app.state.finished).toBeNull();
});

it("T21 退会申請の応答消失では自動再送せず、受付済みとも表示しない", async () => {
  const app = await resume();
  sockets[0].message({ type: "pending", result });
  app.reply({}, 503);
  await app.client.run({ type: "requestDeletion" });
  vi.runAllTimers();
  expect(app.state.session).toBeNull();
  expect(app.state.finished).toBeNull();
  expect(app.state.ended).toBeNull();
  expect(app.state.error).toContain("更新");
  expect(app.requests).toHaveLength(3);
});

it("終了通知前のHTTP更新が遅れて届いても保留結果を失わない", async () => {
  const app = await resume();
  sockets[0].message({ type: "snapshot", generation: 1, snapshot });
  const send = app.defer();
  const refresh = app.client.run({ type: "refresh" });
  sockets[0].message({ type: "pending", result });
  send(Response.json({ room: null }));
  await refresh;
  expect(app.state.finished).toEqual({ seat: "B", result, status: "pending" });
  expect(app.state.room?.roomId).toBe(room.roomId);
  expect(app.state.busy).toBe(false);
});

it("戦績保留後の再接続では通常操作を再送せず、手動更新で同じ結果を照合する", async () => {
  const app = await resume();
  sockets[0].message({ type: "snapshot", generation: 1, snapshot });
  app.client.confirm(input);
  sockets[0].message({ type: "pending", result });
  sockets[0].close();
  vi.runAllTimers();
  sockets[1].message({ type: "snapshot", generation: 2, snapshot });
  expect(sockets[1].send).not.toHaveBeenCalled();
  expect(app.state.finished?.status).toBe("pending");
  app.reply({ room: null, finished: { seat: "B", result } });
  await app.client.run({ type: "refresh" });
  expect(app.state.finished).toEqual({ seat: "B", result, status: "recorded" });
});

it.each([true, false])(
  "保留中の手動更新で同じ部屋に再接続する（失効済み：%s）",
  async (replaced) => {
    const app = await resume();
    sockets[0].message({ type: "snapshot", generation: 1, snapshot });
    sockets[0].message({ type: "pending", result });
    if (replaced) sockets[0].message({ type: "replaced" });
    app.reply({ room: { ...room, status: "starting" } });
    await app.client.run({ type: "refresh" });
    expect(app.state.finished).toEqual({ seat: "B", result, status: "pending" });
    expect(sockets).toHaveLength(2);
    sockets[1].message({ type: "ended", result });
    expect(app.state.finished?.status).toBe("recorded");
  },
);

it("保留中の不一致・旧応答・無効化通知では結果を覆さず、次戦を解放しない", async () => {
  const app = await resume();
  const ws = sockets[0];
  ws.message({ type: "snapshot", generation: 1, snapshot });
  ws.message({ type: "pending", result });
  ws.message({ type: "ended", result: { ...result, loser: "A" } });
  ws.message({ type: "ended", result: { kind: "invalid", reason: "bothMissing" } });
  expect(app.state.finished).toEqual({ seat: "B", result, status: "pending" });
  for (const reply of [
    { room: null },
    { room: null, finished: { seat: "B", result: { ...result, loser: "A" } } },
    { room: { ...room, roomId: "another-room", status: "starting" } },
  ]) {
    app.reply(reply);
    await app.client.run({ type: "refresh" });
    expect(app.state.finished?.status).toBe("pending");
    expect(app.state.room?.roomId).toBe(room.roomId);
  }
  ws.message({ type: "ended", result });
  expect(app.state.finished?.status).toBe("recorded");
});

it.each(["A", "B"] as const)(
  "席%sの再読込で未反映から反映済みに進み、ロビーに戻れる",
  async (seat) => {
    const app = setup();
    app.reply(session);
    app.reply({ room: { ...room, seat, status: "starting" } });
    await app.client.start();
    const settled = { ...result, kind: "settled", loser: null };
    sockets[0].message({ type: "pending", result: settled });
    expect(app.state.finished).toEqual({ seat, result: settled, status: "pending" });
    sockets[0].message({ type: "ended", result: settled });
    expect(app.state.finished).toEqual({ seat, result: settled, status: "recorded" });
    app.reply({ rematch: { status: "closed" }, serverNow: 20_000 });
    await app.client.dismissResult();
    expect(app.state.finished).toBeNull();
  },
);

it("降参保存が保留になったら明示更新で再接続し、未保存なら再確認できる", async () => {
  const app = await resume();
  sockets[0].message({ type: "snapshot", generation: 1, snapshot });
  expect(app.client.surrender(snapshot)).toBe(true);
  sockets[0].message({ type: "held" });
  app.reply({ room: { ...room, status: "starting" } });
  await app.client.run({ type: "refresh" });
  expect(sockets).toHaveLength(2);
  sockets[1].message({ type: "snapshot", generation: 2, snapshot });
  expect(sockets[1].send).not.toHaveBeenCalled();
  expect(app.client.surrender(snapshot)).toBe(true);
});

it("待機室の消失時にはその部屋だけを照合する", async () => {
  const app = await resume();
  app.reply({ room: null, finished: null, released: true });
  await app.client.run({ type: "refresh" });
  expect(app.requests.at(-1)?.body).toEqual({
    type: "refresh",
    sessionId: session.sessionId,
    roomId: room.roomId,
  });
  expect(app.state.finished).toBeNull();
});

it("反映後に結果の閲覧期限が切れても、席の解放を確認できればロビーへ戻る", async () => {
  const app = await resume();
  sockets[0].message({ type: "pending", result });
  app.reply({ room: null, finished: null, released: true });
  await app.client.run({ type: "refresh" });
  expect(app.state.finished).toBeNull();
  expect(app.state.room).toBeNull();
  expect(app.state.ended).toContain("閲覧期限");
});

it("双方不在の後は席が解放されていてもHTTPで無効理由を表示する", async () => {
  const app = setup();
  app.reply(session);
  app.reply({
    room: null,
    finished: null,
    invalid: { kind: "invalid", reason: "bothMissing", at: 11000 },
  });
  await app.client.start();
  expect(app.state.ended).toContain("双方の切断");
  expect(sockets).toHaveLength(0);
});

const serviceFailure = { kind: "invalid", reason: "serviceFailure", at: 12_000 };
const serviceFailureMessage =
  "サービス障害で対戦を続けられなかったため無効試合です。戦績には反映されません。";

it.each([serviceFailure, { kind: "invalid", reason: "bothMissing", at: 11_000 }])(
  "T22/T23 席の解放を確認できない無効試合は新規作成の拒否後も理由と対処を示す（$reason）",
  async (invalid) => {
    const app = await resume();
    sockets[0].message({ type: "ended", result: invalid, releaseUnconfirmed: true });
    expect(app.state.ended).toContain(
      invalid.reason === "bothMissing" ? "双方の切断" : "サービス障害",
    );
    expect(app.state.ended).toContain("戦績には反映されません");
    expect(app.state.ended).toContain("席の解放");
    expect(app.state.ended).toContain("更新");
    expect(app.state.room).toBeNull();
    expect(app.state.finished).toBeNull();
    expect(app.state.rematch).toBeNull();
    app.reply({}, 409);
    await app.client.run({ type: "create" });
    expect(app.state.ended).toContain("席の解放");
    app.reply({ room: { ...room, status: "starting" } });
    await app.client.run({ type: "refresh" });
    sockets[1].message({ type: "ended", result: invalid, releaseUnconfirmed: true });
    expect(app.state.ended).toContain("席の解放");
    expect(app.state.room).toBeNull();
    app.reply({ room: null, invalid });
    await app.client.run({ type: "refresh" });
    expect(app.state.ended).toContain("無効試合");
    expect(app.state.ended).not.toContain("席の解放");
    expect(app.state.error).toBe("");
  },
);

it("障害による無効通知は進行中の更新を打ち切り、遅い応答でも対戦に戻さない", async () => {
  const app = await resume();
  const ws = sockets[0];
  ws.message({ type: "snapshot", generation: 1, snapshot });
  const send = app.defer();
  const refresh = app.client.run({ type: "refresh" });
  ws.message({ type: "ended", result: serviceFailure });
  expect(app.state.ended).toBe(serviceFailureMessage);
  expect(app.state.room).toBeNull();
  expect(app.state.finished).toBeNull();
  expect(app.state.busy).toBe(false);
  expect(ws.readyState).toBe(3);
  expect(app.client.confirm(input)).toBe(false);
  send(Response.json({ room: { ...room, status: "starting" } }));
  await refresh;
  vi.runAllTimers();
  expect(app.state.ended).toBe(serviceFailureMessage);
  expect(app.state.room).toBeNull();
  expect(sockets).toHaveLength(1);
});

it("障害で解放された席の更新と再読込で同じ無効理由を表示する", async () => {
  const app = await resume();
  sockets[0].message({ type: "snapshot", generation: 1, snapshot });
  app.reply({ room: null, finished: null, invalid: serviceFailure });
  await app.client.run({ type: "refresh" });
  expect(app.state.ended).toBe(serviceFailureMessage);
  expect(app.state.room).toBeNull();
  expect(app.state.finished).toBeNull();
  expect(sockets[0].readyState).toBe(3);
  sockets[0].message({
    type: "ended",
    result: { kind: "invalid", reason: "bothMissing", at: 10_000 },
  });
  expect(app.state.ended).toBe(serviceFailureMessage);

  const reloaded = setup();
  reloaded.reply(session);
  reloaded.reply({ room: null, finished: null, invalid: serviceFailure });
  await reloaded.client.start();
  expect(reloaded.state.ended).toBe(serviceFailureMessage);
  expect(sockets).toHaveLength(1);
});

it.each([
  [{ kind: "invalid", reason: "bothMissing" }, "双方の切断が10秒続いたため無効試合です。"],
  [{ kind: "invalid" }, "対戦を続行できないため無効試合です。"],
  [{ kind: "invalid", reason: "futureReason" }, "対戦を続行できないため無効試合です。"],
])("旧形式や未知の無効理由を両方の経路で従来どおり表示する %#", async (invalid, message) => {
  const live = await resume();
  sockets[0].message({ type: "ended", result: invalid });
  expect(live.state.ended).toBe(message);

  const reloaded = setup();
  reloaded.reply(session);
  reloaded.reply({ room: null, invalid });
  await reloaded.client.start();
  expect(reloaded.state.ended).toBe(message);
});

it.each([undefined, null, "12000", {}, true, -1, 1.25, Number.MAX_SAFE_INTEGER + 1])(
  "不正な障害時刻 %j を両方の経路で採用しない",
  async (at) => {
    const app = await resume();
    const ws = sockets[0];
    ws.message({ type: "snapshot", generation: 1, snapshot });
    const invalid = { ...serviceFailure, at };
    ws.message({ type: "ended", result: invalid });
    expect(app.state.ended).toBeNull();
    expect(app.state.room?.roomId).toBe(room.roomId);
    expect(app.state.board.snapshot).toEqual(snapshot);
    expect(ws.readyState).toBe(1);
    app.reply({ room: null, invalid });
    await app.client.run({ type: "refresh" });
    expect(app.state.ended).toBeNull();
    expect(app.state.room?.roomId).toBe(room.roomId);
    expect(app.state.board.snapshot).toEqual(snapshot);
    expect(app.state.error).not.toBe("");
    expect(ws.readyState).toBe(1);
  },
);

it.each([["invalid"], [[]], [{}], [{ kind: "other", reason: "serviceFailure", at: 12_000 }]])(
  "不正な無効通知 %j で終了しない",
  async (invalid) => {
    const app = await resume();
    const ws = sockets[0];
    ws.message({ type: "snapshot", generation: 1, snapshot });
    ws.message({ type: "ended", result: invalid });
    expect(app.state.room?.roomId).toBe(room.roomId);
    expect(app.state.board.snapshot).toEqual(snapshot);
    app.reply({ room: null, invalid });
    await app.client.run({ type: "refresh" });
    expect(app.state.room?.roomId).toBe(room.roomId);
    expect(app.state.board.snapshot).toEqual(snapshot);
    expect(app.state.ended).toBeNull();
    expect(app.state.error).not.toBe("");
    expect(ws.readyState).toBe(1);
  },
);

it("古い接続の障害通知は無視し、現在の接続からの通知を採用する", async () => {
  const app = await resume();
  const first = sockets[0];
  first.message({ type: "snapshot", generation: 1, snapshot });
  first.close();
  vi.runAllTimers();
  const current = sockets[1];
  current.message({ type: "snapshot", generation: 2, snapshot });
  first.message({ type: "ended", result: serviceFailure });
  expect(app.state.ended).toBeNull();
  expect(app.state.board.snapshot).toEqual(snapshot);
  current.message({ type: "ended", result: serviceFailure });
  expect(app.state.ended).toBe(serviceFailureMessage);
});

it("障害による無効通知と更新は先に保留された対戦結果を覆さない", async () => {
  const app = await resume();
  const ws = sockets[0];
  ws.message({ type: "snapshot", generation: 1, snapshot });
  ws.message({ type: "pending", result });
  ws.message({ type: "ended", result: serviceFailure });
  app.reply({ room: null, invalid: serviceFailure });
  await app.client.run({ type: "refresh" });
  expect(app.state.finished).toEqual({ seat: "B", result, status: "pending" });
  expect(app.state.ended).toBeNull();
  expect(app.state.room?.roomId).toBe(room.roomId);
  expect(ws.readyState).toBe(1);
  ws.message({ type: "ended", result });
  ws.message({ type: "ended", result: serviceFailure });
  expect(app.state.finished).toEqual({ seat: "B", result, status: "recorded" });
  expect(app.state.ended).toBeNull();
});

it("通常の終了後に遅着した障害無効のHTTP応答を無視する", async () => {
  const app = await resume();
  const ws = sockets[0];
  ws.message({ type: "snapshot", generation: 1, snapshot });
  const send = app.defer();
  const refresh = app.client.run({ type: "refresh" });
  ws.message({ type: "ended", result });
  send(Response.json({ room: null, invalid: serviceFailure }));
  await refresh;
  expect(app.state.finished).toEqual({ seat: "B", result, status: "recorded" });
  expect(app.state.ended).toBeNull();
  expect(app.state.room).toBeNull();
});

it.each([
  ["pending", result],
  ["ended", result],
  ["pending", { ...result, kind: "settled" }],
  ["ended", { ...result, kind: "settled" }],
] as const)(
  "局間に切断し再接続で%sだけ届いたとき、前局の精算を付けない（%#）",
  async (type, ending) => {
    const app = await resume();
    const interval: BoardSnapshot = {
      ...snapshot,
      mode: "deathmatch",
      handNumber: 1,
      board: {
        status: "draw_settled",
        seat: "B",
        dealer: "A",
        honba: 0,
        deposits: 0,
        wallRemaining: 0,
        players: { A: player, B: player },
        hands: { A: [1], B: [2] },
        outcome: {
          kind: "draw",
          declared: { A: false, B: false },
          offenders: [],
          delta: { A: 0, B: 0 },
        },
      },
      decision: {
        receiptId: 9,
        openedAt: 20,
        deadline: 20_020,
        phase: "interval",
        seat: "B",
        submitted: false,
        drawOfferedBy: null,
        canOfferDraw: true,
        canAcceptDraw: false,
      },
    };
    sockets[0].message({ type: "snapshot", generation: 1, snapshot: interval });
    expect(app.state.board.snapshot?.decision?.phase).toBe("interval");
    sockets[0].close();
    vi.runAllTimers();
    sockets[1].message({ type, result: ending });
    expect(app.state.finished?.result).toEqual(ending);
    expect(app.state.finished?.settlement).toBeUndefined();
    if (type === "pending") {
      sockets[1].message({ type: "ended", result: ending });
      expect(app.state.finished?.status).toBe("recorded");
      expect(app.state.finished?.settlement).toBeUndefined();
    }
  },
);

it.each(["同じ接続", "再接続", "手動更新", "通知前に切断"])(
  "飛びの精算は反映待ちから完了まで保ち、ロビーには持ち越さない（%s）",
  async (path) => {
    const app = await resume();
    const board = {
      status: "chombo",
      seat: "B",
      dealer: "A",
      honba: 0,
      deposits: 0,
      wallRemaining: 9,
      players: { A: { ...player, points: -1000 }, B: { ...player, points: 201000 } },
      hands: { A: [1], B: [2] },
      outcome: {
        kind: "chombo",
        offender: "A",
        reason: "invalid_tsumo",
        payment: 48000,
        delta: { A: -48000, B: 48000 },
      },
    };
    const settled = { ...snapshot, board, decision: null };
    sockets[0].message({ type: "snapshot", snapshot: settled, generation: 1 });
    const ended = { ...result, kind: "settled", loser: "A", points: { A: -1000, B: 201000 } };
    if (path === "通知前に切断") {
      sockets[0].close();
      vi.runAllTimers();
    }
    sockets.at(-1)!.message({ type: "pending", result: ended });
    expect(app.state.finished?.settlement).toEqual(settled);
    if (path === "手動更新") {
      app.reply({ room: null, finished: { seat: "B", result: ended } });
      await app.client.run({ type: "refresh" });
    } else {
      if (path === "再接続") {
        sockets[0].close();
        vi.runAllTimers();
        sockets[1].message({ type: "pending", result: ended });
      }
      sockets.at(-1)!.message({ type: "ended", result: ended });
    }
    expect(app.state.finished?.status).toBe("recorded");
    expect(app.state.finished?.settlement).toEqual(settled);
    app.reply({ rematch: { status: "closed" }, serverNow: 20_000 });
    await app.client.dismissResult();
    expect(app.state.finished).toBeNull();
    expect(app.state.board.snapshot).toBeNull();
  },
);

it("再開時に戦績通知がなくてもロビーを表示する", async () => {
  const app = setup();
  app.reply(session);
  app.reply({ room: null, finished: null });
  await app.client.start();
  expect(app.state.error).toBe("");
  expect(app.state.finished).toBeNull();
});

it("反映済みの再読込で結果を表示し、不正な結果は採用しない", async () => {
  const app = setup();
  app.reply(session);
  app.reply({ room: null, finished: { seat: "A", result } });
  await app.client.start();
  expect(app.state.finished).toEqual({ seat: "A", result, status: "recorded" });
  expect(sockets).toHaveLength(0);
  app.reply({ room });
  await app.client.run({ type: "refresh" });
  const ws = sockets[0];
  ws.message({ type: "snapshot", generation: 1, snapshot });
  ws.message({ type: "pending", result: { ...result, wins: { A: -1, B: 0 } } });
  ws.message({ type: "ended", result: { ...result, points: { A: 0 } } });
  ws.message({ type: "ended", result: { ...result, loser: null } });
  expect(app.state.finished).toBeNull();
  expect(app.state.room).not.toBeNull();
});

it("T10/T14 同一文書で受けたURLをすぐ除去し、席の確認後にプレビューだけを表示する", async () => {
  const app = setup("?source=launcher");
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();

  app.navigate("#section");
  expect(location.hash).toBe("#section");
  app.navigate("#invite=invalid");
  expect(location.hash).toBe("");
  expect(app.requests).toHaveLength(2);

  app.reply({ room: null });
  app.reply({ preview });
  app.navigate(`#invite=${token}`);
  expect(location.hash).toBe("");
  expect(app.replaceState).toHaveBeenLastCalledWith(null, "", "/?source=launcher");
  await vi.waitFor(() => expect(app.state.preview).toEqual(preview));
  expect(app.requests.slice(2).map(({ body }) => body)).toEqual([
    { type: "refresh", sessionId: session.sessionId },
    { type: "preview", sessionId: session.sessionId, invite: { token } },
  ]);
  expect(sockets).toHaveLength(0);
  app.reply({ room });
  await app.client.run({ type: "join" });
  expect(app.requests.at(-1)?.body).toEqual({
    type: "join",
    sessionId: session.sessionId,
    roomId: preview.roomId,
    invite: { token },
  });
  expect(sockets).toHaveLength(1);
  app.client.dispose();
});

it("T10/T14 未ログインで受けた招待はゲスト登録まで保持し、勝手に参加しない", async () => {
  const app = setup();
  app.reply({}, 401);
  await app.client.start();
  app.navigate(`#invite=${token}`);
  expect(location.hash).toBe("");
  expect(app.requests).toHaveLength(1);
  app.reply(session);
  app.reply({ preview });
  await app.client.run({ type: "guest", nickname: session.nickname });
  expect(app.state.preview).toEqual(preview);
  expect(app.requests.map(({ body }) => body)).toEqual([
    { type: "resume" },
    { type: "guest", nickname: session.nickname },
    { type: "preview", sessionId: session.sessionId, invite: { token } },
  ]);
  expect(sockets).toHaveLength(0);
  app.client.dispose();
});

it("T10/T14 ゲスト登録中の招待は認証を中断せず、最後の招待だけを照合する", async () => {
  const app = setup();
  app.reply({}, 401);
  await app.client.start();
  const reply = app.defer();
  const guest = app.client.run({ type: "guest", nickname: session.nickname });
  const signal = app.fetch.mock.calls.at(-1)?.[1].signal;
  const latest = "b".repeat(64);
  app.navigate(`#invite=${token}`);
  app.navigate(`#invite=${latest}`);
  expect(location.hash).toBe("");
  expect(signal?.aborted).toBe(false);
  app.reply({ room: null });
  app.reply({ preview });
  reply(Response.json(session));
  await guest;
  expect(app.state.preview).toEqual(preview);
  expect(app.requests.slice(1).map(({ body }) => body)).toEqual([
    { type: "guest", nickname: session.nickname },
    { type: "refresh", sessionId: session.sessionId },
    { type: "preview", sessionId: session.sessionId, invite: { token: latest } },
  ]);
  expect(sockets).toHaveLength(0);
  app.client.dispose();
});

it("T13/T14 パスキー認証中の招待は認証を中断せず、交代後の本人と席を確認する", async () => {
  const app = setup();
  virtualBrowser();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  app.reply({ challenge: "login" });
  const reply = app.defer();
  const login = app.client.run({ type: "loginPasskey" });
  await vi.waitFor(() => expect(app.requests).toHaveLength(4));
  const signal = app.fetch.mock.calls.at(-1)?.[1].signal;
  app.navigate(`#invite=${token}`);
  expect(location.hash).toBe("");
  expect(signal?.aborted).toBe(false);
  const current = { ...session, registered: true, sessionId: crypto.randomUUID() };
  app.reply({ room: null });
  app.reply({ room: null });
  app.reply({ preview });
  reply(Response.json(current));
  await login;
  expect(app.state.session).toEqual(current);
  expect(app.state.preview).toEqual(preview);
  const roomRequests = app.requests.slice(4).map(({ body }) => body);
  expect(roomRequests).toEqual([
    { type: "refresh", sessionId: current.sessionId },
    { type: "refresh", sessionId: current.sessionId },
    { type: "preview", sessionId: current.sessionId, invite: { token } },
  ]);
  expect(sockets).toHaveLength(0);
  app.client.dispose();
});

it("T10/T17 起動時の席照合中に招待を受けても本人の席を優先する", async () => {
  const app = setup();
  app.reply(session);
  const reply = app.defer();
  const starting = app.client.start();
  await vi.waitFor(() => expect(app.requests).toHaveLength(2));
  app.navigate(`#invite=${token}`);
  expect(location.hash).toBe("");
  reply(Response.json({ room }));
  await starting;
  expect(app.state.room).toEqual(room);
  expect(app.state.preview).toBeNull();
  expect(app.requests).toHaveLength(2);
  expect(sockets).toHaveLength(1);
  app.client.dispose();
});

it("T10/T17 招待の照合で別タブの席が見つかっても自動で接続を奪わない", async () => {
  const app = setup();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  app.reply({ room: { ...room, status: "starting" } });
  app.navigate(`#invite=${token}`);
  await vi.waitFor(() => expect(sockets).toHaveLength(1));
  expect(sockets[0].protocols.at(-1)).toBe("first");
  expect(app.state.preview).toBeNull();
  sockets[0].message({ type: "replaced" });
  expect(app.state.board.connection).toBe("replaced");
  expect(app.requests).toHaveLength(3);
  app.client.dispose();
});

it.each([null, 4])(
  "T10/T17 招待からの席照合は再試行後も確認済み世代だけで復帰する（世代：%s）",
  async (generation) => {
    vi.useFakeTimers();
    const storage = tabStorage();
    const app = setup();
    app.reply(session);
    app.reply({ room: null });
    await app.client.start();
    if (generation)
      storage.set(
        "chinitsu:connection",
        JSON.stringify({ roomId: room.roomId, seat: room.seat, generation }),
      );
    app.reply({}, 503);
    app.reply({ room: { ...room, status: "starting" } });
    app.navigate(`#invite=${token}`);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(1);
    expect(sockets[0].protocols.at(-1)).toBe(generation ? `g.${generation}` : "first");
    expect(app.state.preview).toBeNull();
    app.client.dispose();
  },
);

it.each([200, 404])(
  "T10/T14 遅い旧プレビューの応答 %i を中止し、新しい招待を優先する",
  async (status) => {
    const app = setup();
    app.reply(session);
    app.reply({ room: null });
    await app.client.start();
    const oldReply = app.defer();
    const old = app.client.run({ type: "preview", code: "001234" });
    const signal = app.fetch.mock.calls.at(-1)?.[1].signal;
    const latest = { ...preview, roomId: crypto.randomUUID(), nickname: "新しい部屋主" };
    app.reply({ room: null });
    const latestReply = app.defer();
    app.navigate(`#invite=${token}`);
    expect(location.hash).toBe("");
    expect(signal?.aborted).toBe(true);
    await vi.waitFor(() => expect(app.requests).toHaveLength(5));
    await app.client.run({ type: "join" });
    expect(app.requests).toHaveLength(5);
    latestReply(Response.json({ preview: latest }));
    await vi.waitFor(() => expect(app.state.preview).toEqual(latest));
    oldReply(Response.json(status === 200 ? { preview } : {}, { status }));
    await old;
    expect(app.state.preview).toEqual(latest);
    expect(app.state.error).toBe("");
    expect(sockets).toHaveLength(0);
    app.reply({
      room: { ...room, roomId: latest.roomId, names: { ...room.names, A: latest.nickname } },
    });
    await app.client.run({ type: "join" });
    expect(app.requests.at(-1)?.body).toEqual({
      type: "join",
      sessionId: session.sessionId,
      roomId: latest.roomId,
      invite: { token },
    });
    app.client.dispose();
  },
);

it("T10/T14 起動時の旧URLのプレビューより後から受けた招待を優先する", async () => {
  const app = setup(`#invite=${token}`);
  app.reply(session);
  app.reply({ room: null });
  const oldReply = app.defer();
  const starting = app.client.start();
  await vi.waitFor(() => expect(app.requests).toHaveLength(3));
  const signal = app.fetch.mock.calls.at(-1)?.[1].signal;
  const latest = "b".repeat(64);
  const latestPreview = { ...preview, roomId: crypto.randomUUID() };
  app.reply({ room: null });
  app.reply({ preview: latestPreview });
  app.navigate(`#invite=${latest}`);
  expect(signal?.aborted).toBe(true);
  await vi.waitFor(() => expect(app.state.preview).toEqual(latestPreview));
  oldReply(Response.json({ preview }));
  await starting;
  expect(app.state.preview).toEqual(latestPreview);
  expect(app.requests.at(-1)?.body).toEqual({
    type: "preview",
    sessionId: session.sessionId,
    invite: { token: latest },
  });
  expect(sockets).toHaveLength(0);
  app.client.dispose();
});

it.each([true, false])(
  "T10/T14 明示的な参加中の招待はその結果を待つ（参加成功：%s）",
  async (joined) => {
    const app = setup();
    app.reply(session);
    app.reply({ room: null });
    await app.client.start();
    app.reply({ preview });
    await app.client.run({ type: "preview", code: "001234" });
    const reply = app.defer();
    const joining = app.client.run({ type: "join" });
    const signal = app.fetch.mock.calls.at(-1)?.[1].signal;
    app.navigate(`#invite=${token}`);
    expect(location.hash).toBe("");
    expect(signal?.aborted).toBe(false);
    expect(app.state.preview).toBeNull();
    if (!joined) {
      app.reply({ room: null });
      app.reply({ preview });
    }
    reply(Response.json(joined ? { room } : {}, { status: joined ? 200 : 409 }));
    await joining;
    expect(app.state.room).toEqual(joined ? room : null);
    expect(app.state.preview).toEqual(joined ? null : preview);
    expect(
      app.requests.filter(({ body }) => (body as { type: string }).type === "join"),
    ).toHaveLength(1);
    expect(sockets).toHaveLength(joined ? 1 : 0);
    app.client.dispose();
  },
);

it.each(["waiting", "playing", "replaced", "reconnecting"])(
  "T10/T17 %s 中の招待はURLから除くだけで、接続や復帰を変えない",
  async (phase) => {
    const app = await resume();
    const ws = sockets[0];
    if (phase === "waiting") ws.message({ type: "lobby", room, generation: 4, connectionId });
    else ws.message({ type: "snapshot", generation: 4, snapshot });
    if (phase === "replaced") ws.message({ type: "replaced" });
    if (phase === "reconnecting") ws.close();
    const before = app.state;
    const count = app.requests.length;
    app.navigate(`#invite=${token}`);
    expect(location.hash).toBe("");
    expect(app.state).toBe(before);
    expect(app.requests).toHaveLength(count);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(phase === "reconnecting" ? 2 : 1);
    if (phase === "reconnecting") expect(sockets[1].protocols.at(-1)).toBe("g.4");
    app.client.dispose();
  },
);

it.each(["起動時", "席照合中", "ロビーに戻った後"])(
  "T10/T14 %sの招待は前の終了通知が残っていてもプレビューできる",
  async (when) => {
    const hash = `#invite=${token}`;
    const app = setup(when === "起動時" ? hash : "");
    const previous = { room: null, finished: { seat: "B", result } };
    app.reply(session);
    if (when === "ロビーに戻った後") {
      app.reply(previous);
      await app.client.start();
      expect(app.state.finished?.status).toBe("recorded");
      await app.client.dismissResult();
      app.reply(previous);
      app.reply({ preview });
      app.navigate(hash);
    } else if (when === "席照合中") {
      const reply = app.defer();
      const starting = app.client.start();
      await vi.waitFor(() => expect(app.requests).toHaveLength(2));
      app.navigate(hash);
      app.reply(previous);
      app.reply({ preview });
      reply(Response.json(previous));
      await starting;
    } else {
      app.reply(previous);
      app.reply({ preview });
      await app.client.start();
    }
    await vi.waitFor(() => expect(app.state.busy).toBe(false));
    expect(app.state.preview).toEqual(preview);
    expect(app.state.finished).toBeNull();
    expect(sockets).toHaveLength(0);
    app.client.dispose();
  },
);

it.each(["rematch", "invalid"])("T10/T14 未着席なら前の%s通知は招待を妨げない", async (kind) => {
  const app = setup();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  app.reply(
    kind === "rematch"
      ? { room: null, ...offer("offered") }
      : { room: null, invalid: { kind: "invalid", reason: "bothMissing" } },
  );
  app.reply({ preview });
  app.navigate(`#invite=${token}`);
  await vi.waitFor(() => expect(app.state.busy).toBe(false));
  expect(app.state.preview).toEqual(preview);
  expect(app.requests).toHaveLength(4);
  expect(sockets).toHaveLength(0);
  app.client.dispose();
});

it("T10/T14 結果画面と再戦照会中の招待は結果を覆さない", async () => {
  const app = await resume();
  const ws = sockets[0];
  ws.message({ type: "pending", result });
  let before = app.state;
  app.navigate(`#invite=${token}`);
  expect(location.hash).toBe("");
  expect(app.state).toBe(before);
  app.reply(offer("offered"));
  ws.message({ type: "ended", result });
  await vi.advanceTimersByTimeAsync(0);
  before = app.state;
  const count = app.requests.length;
  app.navigate(`#invite=${token}`);
  expect(location.hash).toBe("");
  expect(app.state).toBe(before);
  expect(app.requests).toHaveLength(count);
  expect(app.state.finished?.status).toBe("recorded");
  expect(app.state.rematch).not.toBeNull();
  app.client.dispose();
});

it("T14 破棄後は招待のリスナーと遅いプレビューを処理しない", async () => {
  const app = setup();
  app.reply(session);
  app.reply({ room: null });
  await app.client.start();
  app.reply({ room: null });
  const reply = app.defer();
  app.navigate(`#invite=${token}`);
  await vi.waitFor(() => expect(app.requests).toHaveLength(4));
  const signal = app.fetch.mock.calls.at(-1)?.[1].signal;
  const before = app.state;
  app.client.dispose();
  expect(signal?.aborted).toBe(true);
  reply(Response.json({ preview }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(app.state).toBe(before);
  app.navigate(`#invite=${token}`);
  expect(location.hash).not.toBe("");
  expect(app.requests).toHaveLength(4);
});

it("破棄後は遅れた応答・通知・復帰タイマーで再開しない", async () => {
  const app = await resume();
  sockets[0].message({ type: "lobby", connectionId, generation: 4, room });
  sockets[0].close();
  const send = app.defer();
  const pending = app.client.run({ type: "refresh" });
  const before = app.state;
  app.client.dispose();
  send(Response.json({ room }));
  await pending;
  sockets[0].message({ type: "snapshot", generation: 4, snapshot });
  vi.runAllTimers();
  expect(app.state).toBe(before);
  expect(sockets).toHaveLength(1);
});
