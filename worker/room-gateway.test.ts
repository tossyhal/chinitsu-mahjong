import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sqlite } from "../tests/account-fixtures.ts";
import { admit, CapacityUnavailable } from "./accounts/admission.ts";
import { authenticateGuest } from "./accounts/guests.ts";
import { finishedNotice } from "./accounts/finished.ts";
import { invalidNotice } from "./accounts/invalid.ts";
import { rematchState, respondToRematch } from "./accounts/rematch.ts";
import {
  createRoom,
  currentHostCode,
  currentSeat,
  previewRoom,
  reserveSeat,
} from "./accounts/seats.ts";
import gateway from "./index";

vi.mock("./accounts/guests.ts", () => ({ authenticateGuest: vi.fn() }));
vi.mock("./accounts/finished.ts", () => ({ finishedNotice: vi.fn() }));
vi.mock("./accounts/invalid.ts", () => ({ invalidNotice: vi.fn() }));
vi.mock("./accounts/rematch.ts", () => ({ rematchState: vi.fn(), respondToRematch: vi.fn() }));
vi.mock("./accounts/seats.ts", () => ({
  createRoom: vi.fn(),
  currentHostCode: vi.fn(),
  currentSeat: vi.fn(),
  previewRoom: vi.fn(),
  reserveSeat: vi.fn(),
}));
vi.mock("./accounts/admission.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./accounts/admission.ts")>()),
  admit: vi.fn(async () => true),
}));

const guest = {
  playerId: "internal",
  nickname: "雀",
  nicknameVersion: 0,
  sessionId: crypto.randomUUID(),
  generation: 2,
  expiresAt: Date.now() + 60_000,
};
const roomId = crypto.randomUUID();
const seat = {
  roomId,
  playerId: guest.playerId,
  reservationId: "reservation",
  seat: "B",
  mode: "deathmatch",
  confirmed: true,
  expiresAt: 1,
} as const;
const origin = "https://game.example";
const env = { DB: {} as D1Database };
const send = vi.fn(async (_request: Request) => new Response(null, { status: 204 }));
const getByName = vi.fn(() => ({ fetch: send }));
const ctx = { exports: { GameTable: { getByName } } } as unknown as ExecutionContext;
const protocols = `chinitsu-v1, s.${guest.sessionId}, r.${roomId}, g.3`;
function open(protocol = protocols, from = origin, db = env.DB) {
  return gateway.fetch(
    new Request(`${origin}/api/socket`, {
      headers: {
        Upgrade: "websocket",
        Origin: from,
        "Sec-WebSocket-Protocol": protocol,
        Cookie: "private",
        "X-Seat": "A",
      },
    }),
    { ...env, DB: db },
    ctx,
  );
}
function fakeUpgrade() {
  const client = {};
  const server = { accept: vi.fn(), send: vi.fn(), close: vi.fn() };
  vi.stubGlobal(
    "WebSocketPair",
    class {
      0 = client;
      1 = server;
    },
  );
  const NativeResponse = Response;
  vi.stubGlobal(
    "Response",
    class extends NativeResponse {
      #upgraded: boolean;
      webSocket: WebSocket | null;
      constructor(body: BodyInit | null = null, init: ResponseInit = {}) {
        super(body, init.status === 101 ? { ...init, status: 200 } : init);
        this.#upgraded = init.status === 101;
        this.webSocket = init.webSocket ?? null;
      }
      override get status() {
        return this.#upgraded ? 101 : super.status;
      }
    },
  );
  return { client, server };
}
function post(input: object, recoveryOnly?: Response) {
  return gateway.fetch(
    new Request(`${origin}/api/room`, {
      method: "POST",
      headers: { Origin: origin, "X-Chinitsu": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: guest.sessionId, ...input }),
    }),
    { ...env, recoveryOnly },
    ctx,
  );
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(authenticateGuest).mockResolvedValue(guest);
  vi.mocked(finishedNotice).mockReset().mockResolvedValue(null);
  vi.mocked(invalidNotice).mockReset().mockResolvedValue(null);
  vi.mocked(currentHostCode).mockReset();
  vi.mocked(currentSeat).mockResolvedValue(seat);
  vi.mocked(rematchState).mockResolvedValue({ status: "closed" });
  vi.mocked(respondToRematch).mockResolvedValue({ status: "closed" });
});

it("復帰用の予備枠では認証後の席照会だけを許可し、作成や参加・再戦には使わせない", async () => {
  const limit = new Response(null, { status: 429 });
  for (const type of ["create", "preview", "join", "ready", "leave", "rematch"])
    expect((await post({ type }, limit)).status).toBe(429);
  expect(authenticateGuest).not.toHaveBeenCalled();
  vi.mocked(authenticateGuest).mockResolvedValueOnce(null);
  expect((await post({ type: "refresh" }, limit)).status).toBe(401);
  send.mockResolvedValueOnce(Response.json({ roomId }));
  expect((await post({ type: "refresh" }, limit)).status).toBe(200);
  expect(send).toHaveBeenCalledOnce();
});

describe("部屋の形式", () => {
  it("既定と指定した形式を席予約と卓へ渡し、それ以外は予約前に拒否する", async () => {
    for (const value of [undefined, "deathmatch", "east", "half"] as const) {
      const mode = value ?? "deathmatch";
      const reservation = { ...seat, seat: "A" as const, mode };
      vi.mocked(createRoom).mockResolvedValueOnce({ reservation, token: "t", code: "000001" });
      send.mockResolvedValueOnce(Response.json({ roomId, mode }));
      const response = await post(
        value === undefined ? { type: "create" } : { type: "create", mode: value },
      );
      expect(response.status).toBe(200);
      expect(createRoom).toHaveBeenLastCalledWith(env.DB, guest, expect.any(Number), mode);
      expect(await send.mock.lastCall![0].json()).toMatchObject({ type: "create", seat: { mode } });
    }
    const count = vi.mocked(createRoom).mock.calls.length;
    for (const mode of [null, "", "East", "unknown", 0, false, {}, []]) {
      expect((await post({ type: "create", mode })).status).toBe(400);
    }
    expect((await post({ type: "create", mode: "east", points: 1 })).status).toBe(400);
    expect(
      (await post({ type: "join", roomId, invite: { code: "123456" }, mode: "east" })).status,
    ).toBe(400);
    expect(vi.mocked(createRoom).mock.calls.length).toBe(count);
  });
});

it("T22 作成・開始の枠不足だけを通信障害と区別し、残量や内部エラーを返さない", async () => {
  vi.mocked(createRoom).mockRejectedValueOnce(new CapacityUnavailable());
  const limited = await post({ type: "create" });
  expect(limited.status).toBe(503);
  expect(await limited.json()).toEqual({ error: "capacity" });
  expect(getByName).not.toHaveBeenCalled();
  vi.mocked(createRoom).mockRejectedValueOnce(new Error("private"));
  expect(await (await post({ type: "create" })).json()).toEqual({ error: "request_failed" });
  const ready = { type: "ready", roomId, revision: 1, connectionId: crypto.randomUUID() };
  send.mockResolvedValueOnce(
    new Response("private", { status: 503, headers: { "X-Chinitsu-Admission": "closed" } }),
  );
  const blocked = await post(ready);
  expect(blocked.status).toBe(503);
  expect(await blocked.json()).toEqual({ error: "capacity" });
  send.mockResolvedValueOnce(new Response("private", { status: 503 }));
  expect(await (await post(ready)).json()).toEqual({ error: "request_failed" });
});

describe("再戦の窓口", () => {
  const input = { type: "rematch", roomId, choice: "status" };
  const offered = { status: "offered", roomId, expiresAt: 70_000, mode: "east" } as const;
  const nextRoom = crypto.randomUUID();
  const nextSeat = { ...seat, roomId: nextRoom, mode: "east" } as const;
  const nextView = {
    roomId: nextRoom,
    mode: "east",
    status: "starting",
    expiresAt: 0,
    revision: 1,
    seat: "B",
    names: { A: "東", B: guest.nickname },
    ready: { A: true, B: true },
  } as const;

  it("T10/T12 4キーと対象卓UUID・選択肢だけを受け付け、本人を照合する", async () => {
    for (const malformed of [
      { type: "rematch", choice: "status" },
      { ...input, roomId: "old" },
      { ...input, roomId: "ABCDEF00-0000-0000-0000-000000000000" },
      { ...input, choice: "join" },
      { ...input, choice: null },
      { ...input, extra: true },
      { ...input, sessionId: null },
    ])
      expect((await post(malformed)).status).toBe(400);
    expect(authenticateGuest).not.toHaveBeenCalled();
    expect((await post({ ...input, sessionId: crypto.randomUUID() })).status).toBe(401);
    vi.mocked(authenticateGuest).mockResolvedValueOnce(null);
    expect((await post(input)).status).toBe(401);
    expect(rematchState).not.toHaveBeenCalled();
    expect(respondToRematch).not.toHaveBeenCalled();
  });

  it("T10/T22 照会と辞退は新規受付枠を消費せず、容量不足も再戦状態として返す", async () => {
    vi.mocked(rematchState).mockResolvedValueOnce(offered);
    const status = await post(input);
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({ rematch: offered, serverNow: expect.any(Number) });
    expect(rematchState).toHaveBeenCalledWith(env.DB, guest, roomId);
    vi.mocked(respondToRematch).mockResolvedValueOnce({ status: "closed" });
    expect(await (await post({ ...input, choice: "decline" })).json()).toEqual({
      rematch: { status: "closed" },
      serverNow: expect.any(Number),
    });
    expect(respondToRematch).toHaveBeenCalledWith(
      env.DB,
      guest,
      roomId,
      "decline",
      expect.any(Number),
    );
    expect(admit).not.toHaveBeenCalled();
    vi.mocked(respondToRematch).mockResolvedValueOnce({ status: "capacity" });
    const capacity = await post({ ...input, choice: "accept" });
    expect(capacity.status).toBe(200);
    expect(await capacity.json()).toEqual({
      rematch: { status: "capacity" },
      serverNow: expect.any(Number),
    });
    expect(admit).toHaveBeenCalledWith(env.DB, guest.playerId, "create", expect.any(Number));
    expect(getByName).not.toHaveBeenCalled();
  });

  it("T10/T22 認証と枠照会が期限を跨いでも本文受信直後の時刻を使う", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(69_999);
      vi.mocked(authenticateGuest).mockImplementationOnce(async () => {
        vi.setSystemTime(72_000);
        return guest;
      });
      vi.mocked(admit).mockImplementationOnce(async () => {
        vi.setSystemTime(73_000);
        return true;
      });
      vi.mocked(respondToRematch).mockResolvedValueOnce({ ...offered, status: "waiting" });
      const response = await post({ ...input, choice: "accept" });
      expect(response.status).toBe(200);
      expect(admit).toHaveBeenCalledWith(env.DB, guest.playerId, "create", 69_999);
      expect(respondToRematch).toHaveBeenCalledWith(env.DB, guest, roomId, "accept", 69_999);
      expect(await response.json()).toEqual({
        rematch: { ...offered, status: "waiting" },
        serverNow: 73_000,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("T10/T12 受付制限と照合時のセッション失効を区別する", async () => {
    vi.mocked(admit).mockResolvedValueOnce(false);
    expect((await post({ ...input, choice: "accept" })).status).toBe(429);
    expect(respondToRematch).not.toHaveBeenCalled();
    vi.mocked(rematchState).mockResolvedValueOnce(null);
    expect((await post(input)).status).toBe(401);
    vi.mocked(respondToRematch).mockResolvedValueOnce(null);
    expect((await post({ ...input, choice: "decline" })).status).toBe(401);
    expect(getByName).not.toHaveBeenCalled();
  });

  it("T10/T12 成立時のみ一致する確定席で通常の復帰を送り、招待情報を返さない", async () => {
    const started = { status: "started", roomId: nextRoom } as const;
    vi.mocked(rematchState).mockResolvedValueOnce(started);
    vi.mocked(currentSeat).mockResolvedValueOnce(nextSeat);
    send.mockResolvedValueOnce(
      Response.json({
        ...nextView,
        names: { ...nextView.names, invitation: "private" },
        ready: { ...nextView.ready, token: "private" },
        invitation: "private",
      }),
    );
    const response = await post(input);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      rematch: started,
      room: nextView,
      serverNow: expect.any(Number),
    });
    expect(getByName).toHaveBeenCalledWith(nextRoom);
    const forwarded = send.mock.lastCall![0];
    expect(forwarded.url).toBe("https://table.invalid/lobby");
    expect(forwarded.headers.has("Cookie")).toBe(false);
    expect(await forwarded.json()).toEqual({
      type: "refresh",
      seat: nextSeat,
      nickname: guest.nickname,
    });
    expect(currentHostCode).not.toHaveBeenCalled();
  });

  it("T10/T12 再戦IDと異なる席や未確定席、異なる卓の応答に流さない", async () => {
    const started = { status: "started", roomId: nextRoom } as const;
    for (const reservation of [null, seat, { ...nextSeat, confirmed: false }]) {
      vi.mocked(rematchState).mockResolvedValueOnce(started);
      vi.mocked(currentSeat).mockResolvedValueOnce(reservation);
      expect((await post(input)).status).toBe(409);
    }
    expect(getByName).not.toHaveBeenCalled();
    for (const view of [
      null,
      { ...nextView, roomId },
      { ...nextView, seat: "A" },
      { ...nextView, mode: "half" },
      { ...nextView, status: "waiting" },
      { ...nextView, ready: { A: true, B: false } },
    ]) {
      vi.mocked(rematchState).mockResolvedValueOnce(started);
      vi.mocked(currentSeat).mockResolvedValueOnce(nextSeat);
      send.mockResolvedValueOnce(Response.json(view));
      expect((await post(input)).status).toBe(409);
    }
    vi.mocked(rematchState).mockResolvedValueOnce(started);
    vi.mocked(currentSeat).mockResolvedValueOnce(nextSeat);
    send.mockResolvedValueOnce(new Response("private", { status: 503 }));
    expect(await (await post(input)).json()).toEqual({ error: "request_failed" });
    expect(currentHostCode).not.toHaveBeenCalled();
  });

  it("T10 席なしの照会中に再戦が成立したら解放済みと応答しない", async () => {
    vi.mocked(currentSeat).mockResolvedValue(null);
    for (const target of [{}, { roomId }]) {
      vi.mocked(rematchState).mockResolvedValueOnce({ status: "started", roomId: nextRoom });
      expect((await post({ type: "refresh", ...target })).status).toBe(409);
    }
  });

  it("T10 終了通知に旧卓IDを含め、通知が消えても有効な再戦は席なし更新で見える", async () => {
    vi.mocked(currentSeat).mockResolvedValue(null);
    const notice = {
      roomId,
      seat: "B" as const,
      result: {
        kind: "settled" as const,
        loser: null,
        at: 1,
        points: { A: 100_000, B: 100_000 },
        wins: { A: 0, B: 0 },
        chombos: { A: 0, B: 0 },
        durationMs: 1,
      },
    };
    vi.mocked(finishedNotice).mockResolvedValueOnce(notice);
    expect(await (await post({ type: "refresh" })).json()).toEqual({
      room: null,
      finished: notice,
    });
    expect(rematchState).not.toHaveBeenCalled();
    vi.mocked(finishedNotice).mockResolvedValue(null);
    vi.mocked(invalidNotice).mockResolvedValue(null);
    for (const status of ["open", "waiting", "offered"] as const) {
      vi.mocked(rematchState).mockResolvedValueOnce({ ...offered, status });
      const response = await post({ type: "refresh" });
      expect(await response.json()).toEqual({
        room: null,
        finished: null,
        rematch: { ...offered, status },
        serverNow: expect.any(Number),
      });
      expect(rematchState).toHaveBeenLastCalledWith(env.DB, guest, null);
    }
    vi.mocked(rematchState).mockResolvedValueOnce(offered);
    expect(await (await post({ type: "refresh", roomId })).json()).toEqual({
      room: null,
      finished: null,
      rematch: offered,
      serverNow: expect.any(Number),
      released: true,
    });
    expect(rematchState).toHaveBeenLastCalledWith(env.DB, guest, roomId);
    const invalid = { kind: "invalid", reason: "bothMissing", at: 1 } as const;
    vi.mocked(invalidNotice).mockResolvedValueOnce(invalid);
    const previousCalls = vi.mocked(rematchState).mock.calls.length;
    expect(await (await post({ type: "refresh" })).json()).toEqual({
      room: null,
      finished: null,
      invalid,
    });
    expect(rematchState).toHaveBeenCalledTimes(previousCalls);
    for (const status of ["closed", "expired"] as const) {
      vi.mocked(rematchState).mockResolvedValueOnce({ status });
      expect(await (await post({ type: "refresh" })).json()).toEqual({
        room: null,
        finished: null,
      });
    }
    vi.mocked(rematchState).mockResolvedValueOnce(null);
    expect((await post({ type: "refresh" })).status).toBe(401);
    expect(getByName).not.toHaveBeenCalled();
  });
});

describe("部屋主の待機室への復帰", () => {
  const waiting = { roomId, status: "waiting", seat: "A", names: { A: guest.nickname, B: null } };

  it("T10/T12 卓の応答後に本人の予約を再照合し、既存コードだけを返す", async () => {
    const host = { ...seat, seat: "A" as const };
    const code = "000001";
    vi.mocked(currentSeat).mockResolvedValueOnce(host);
    vi.mocked(currentHostCode).mockResolvedValueOnce(code);
    send.mockResolvedValueOnce(Response.json(waiting));

    const response = await post({ type: "refresh" });
    const body = await response.json<{ invitation?: { code: string; token?: string } }>();
    expect(response.status).toBe(200);
    expect(body.invitation?.code === code).toBe(true);
    expect(Object.keys(body.invitation ?? {})).toEqual(["code"]);
    expect(
      vi.mocked(currentHostCode).mock.invocationCallOrder[0] > send.mock.invocationCallOrder[0],
    ).toBe(true);
    const [checkedDb, checkedGuest, checkedSeat] = vi.mocked(currentHostCode).mock.lastCall ?? [];
    expect(
      checkedDb === env.DB &&
        checkedGuest?.playerId === guest.playerId &&
        checkedGuest?.sessionId === guest.sessionId &&
        checkedGuest?.generation === guest.generation &&
        checkedSeat === host,
    ).toBe(true);
    const forwarded = await send.mock.lastCall![0].json<{ seat: Record<string, unknown> }>();
    expect(!Object.hasOwn(forwarded.seat, "code")).toBe(true);
    expect(!Object.hasOwn(forwarded.seat, "token")).toBe(true);
  });

  it("T10/T12 待機中の同一卓・A席以外と失敗した卓応答では照会しない", async () => {
    const host = { ...seat, seat: "A" as const };
    for (const [reservation, view] of [
      [seat, waiting],
      [host, { ...waiting, seat: "B" }],
      [host, { ...waiting, roomId: crypto.randomUUID() }],
      [host, { ...waiting, status: "starting" }],
      [host, { ...waiting, status: "deleted" }],
      [host, { ...waiting, status: "expired" }],
      [host, { ...waiting, names: null }],
      [host, null],
      [host, "unexpected"],
    ] as const) {
      vi.mocked(currentSeat).mockResolvedValueOnce(reservation);
      send.mockResolvedValueOnce(Response.json(view));
      const response = await post({ type: "refresh" });
      expect(response.status).toBe(200);
      const body = await response.json<Record<string, unknown>>();
      expect(!Object.hasOwn(body, "invitation")).toBe(true);
    }
    vi.mocked(currentSeat).mockResolvedValueOnce(host);
    send.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await post({ type: "refresh" })).status).toBe(503);
    expect(currentHostCode).not.toHaveBeenCalled();
  });

  it("T12 失効・別セッション・席の自己申告では卓もコードも照会しない", async () => {
    vi.mocked(authenticateGuest).mockResolvedValueOnce(null);
    expect((await post({ type: "refresh" })).status).toBe(401);
    expect((await post({ type: "refresh", sessionId: "old" })).status).toBe(401);
    expect((await post({ type: "refresh", seat: "A" })).status).toBe(400);
    expect(currentSeat).not.toHaveBeenCalled();
    expect(currentHostCode).not.toHaveBeenCalled();
    expect(getByName).not.toHaveBeenCalled();
  });

  it("T10/T12 応答中に予約やセッションが失効した場合は後の時刻で再照合し非開示にする", async () => {
    const host = { ...seat, seat: "A" as const };
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      vi.mocked(currentSeat).mockResolvedValueOnce(host);
      vi.mocked(currentHostCode).mockResolvedValueOnce(null);
      send.mockImplementationOnce(async () => {
        vi.setSystemTime(20_000);
        return Response.json(waiting);
      });
      const response = await post({ type: "refresh" });
      const body = await response.json<Record<string, unknown>>();
      expect(response.status).toBe(200);
      expect(!Object.hasOwn(body, "invitation")).toBe(true);
      expect(vi.mocked(currentHostCode).mock.lastCall?.[3]).toBe(20_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("T10 認証後に別タブで改名と部屋作成が済んだら卓に確定した名前で照合する", async () => {
    vi.mocked(currentSeat).mockResolvedValueOnce({ ...seat, seat: "A", confirmed: true });
    vi.mocked(currentHostCode).mockResolvedValueOnce("000001");
    send.mockResolvedValueOnce(Response.json({ ...waiting, names: { A: "変更後", B: null } }));
    const response = await post({ type: "refresh" });
    expect(response.status).toBe(200);
    expect(vi.mocked(currentHostCode).mock.lastCall?.[1].nickname).toBe("変更後");
  });

  it("T10/T22 作成応答消失後の未確定予約も卓で確定してからコードを回復する", async () => {
    const pending = { ...seat, seat: "A" as const, confirmed: false };
    const code = "000001";
    vi.mocked(currentSeat).mockResolvedValueOnce(pending);
    vi.mocked(authenticateGuest)
      .mockResolvedValueOnce(guest)
      .mockResolvedValueOnce({ ...guest, nickname: "変更後" });
    vi.mocked(currentHostCode).mockResolvedValueOnce(code);
    send.mockResolvedValueOnce(Response.json({ ...waiting, names: { A: "変更後", B: null } }));
    const response = await post({ type: "refresh" });
    const body = await response.json<{ invitation?: { code: string; token?: string } }>();
    expect(response.status).toBe(200);
    expect(body.invitation?.code === code).toBe(true);
    expect(Object.keys(body.invitation ?? {})).toEqual(["code"]);
    expect(vi.mocked(currentHostCode).mock.lastCall?.[1].nickname).toBe("変更後");
    expect(vi.mocked(currentHostCode).mock.lastCall?.[2].confirmed).toBe(false);
    expect(await send.mock.lastCall![0].json()).toMatchObject({ nickname: "変更後" });
  });

  it("T12 照合障害は非公開のまま失敗させ、作成と待機操作は従来通りとする", async () => {
    const host = { ...seat, seat: "A" as const };
    const result = { reservation: host, token: "test-token", code: "000001" };
    vi.mocked(createRoom).mockResolvedValueOnce(result);
    send.mockResolvedValueOnce(Response.json({ roomId, status: "waiting", seat: "A" }));
    const created = await (
      await post({ type: "create" })
    ).json<{
      invitation?: { code: string; token: string };
    }>();
    expect(created.invitation?.code === result.code).toBe(true);
    expect(created.invitation?.token === result.token).toBe(true);
    expect(currentHostCode).not.toHaveBeenCalled();

    vi.mocked(currentSeat).mockResolvedValueOnce(host);
    send.mockResolvedValueOnce(Response.json({ roomId, status: "waiting", seat: "A" }));
    const ready = { type: "ready", roomId, revision: 1, connectionId: crypto.randomUUID() };
    const acted = await (await post(ready)).json<Record<string, unknown>>();
    expect(!Object.hasOwn(acted, "invitation")).toBe(true);
    expect(currentHostCode).not.toHaveBeenCalled();

    vi.mocked(currentSeat).mockResolvedValueOnce(host);
    vi.mocked(currentHostCode).mockRejectedValueOnce(new Error("private"));
    send.mockResolvedValueOnce(Response.json(waiting));
    const failed = await post({ type: "refresh" });
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({ error: "request_failed" });
  });
});

describe("卓への接続", () => {
  it("T12 別オリジン、別タブ、別卓、席の自己申告を拒否する", async () => {
    expect((await open(protocols, "https://other.example")).status).toBe(403);
    expect((await open(`${protocols}, A`)).status).toBe(400);
    expect(authenticateGuest).not.toHaveBeenCalled();
    expect((await open(protocols.replace(guest.sessionId, crypto.randomUUID()))).status).toBe(401);
    expect((await open(protocols.replace(roomId, crypto.randomUUID()))).status).toBe(403);
    expect(getByName).not.toHaveBeenCalled();
    expect(finishedNotice).not.toHaveBeenCalled();
    expect(invalidNotice).not.toHaveBeenCalled();
  });
  const settled = {
    kind: "disconnect",
    loser: "A",
    at: 100_000,
    points: { A: 100_000, B: 100_000 },
    wins: { A: 1, B: 0 },
    chombos: { A: 0, B: 0 },
    durationMs: 1_000,
  } as const;
  const invalid = { kind: "invalid", reason: "bothMissing", at: 100_000 } as const;

  it.each([
    ["finished", settled],
    ["both disconnected", invalid],
    ["service failure", { ...invalid, reason: "serviceFailure" as const }],
  ])("T11/T22/T23 sends the %s result when cleanup races with a socket", async (_, result) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      const { client, server } = fakeUpgrade();
      vi.mocked(currentSeat).mockResolvedValueOnce(seat).mockResolvedValueOnce(null);
      if (result.kind === "invalid") vi.mocked(invalidNotice).mockResolvedValueOnce(result);
      else vi.mocked(finishedNotice).mockResolvedValueOnce({ roomId, seat: "B", result });
      send.mockImplementationOnce(async () => {
        vi.setSystemTime(100_020);
        return new Response(null, { status: 409 });
      });

      const response = await open();
      expect(response.status).toBe(101);
      expect(response.headers.get("Sec-WebSocket-Protocol")).toBe("chinitsu-v1");
      expect((response as Response & { webSocket?: unknown }).webSocket).toBe(client);
      expect(server.accept).toHaveBeenCalledOnce();
      expect(server.send).toHaveBeenCalledExactlyOnceWith(
        JSON.stringify({ type: "ended", result }),
      );
      expect(server.close).toHaveBeenCalledExactlyOnceWith(1000, "ended");
      expect(admit).toHaveBeenCalledExactlyOnceWith(env.DB, guest.playerId, "connect", 100_000);
      expect(currentSeat).toHaveBeenCalledTimes(2);
      expect(authenticateGuest).toHaveBeenCalledTimes(2);
      expect(authenticateGuest).toHaveBeenLastCalledWith(env.DB, "private", 100_020);
      expect(finishedNotice).toHaveBeenCalledExactlyOnceWith(
        env.DB,
        guest.playerId,
        roomId,
        100_020,
      );
      if (result.kind === "invalid")
        expect(invalidNotice).toHaveBeenCalledExactlyOnceWith(
          env.DB,
          guest.playerId,
          roomId,
          100_020,
        );
      else expect(invalidNotice).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledOnce();
      expect(getByName).toHaveBeenCalledExactlyOnceWith(roomId);
      expect(vi.mocked(currentSeat).mock.invocationCallOrder[1]).toBeGreaterThan(
        send.mock.invocationCallOrder[0],
      );
      expect(vi.mocked(authenticateGuest).mock.invocationCallOrder[1]).toBeGreaterThan(
        vi.mocked(currentSeat).mock.invocationCallOrder[1],
      );
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it.each([
    ["expired cookie", null],
    ["different player", { ...guest, playerId: "other" }],
    ["different session", { ...guest, sessionId: crypto.randomUUID() }],
    ["rotated session generation", { ...guest, generation: guest.generation + 1 }],
  ])("T12/T17 rejects a %s after the table has released the seat", async (_, current) => {
    vi.mocked(currentSeat).mockResolvedValueOnce(seat).mockResolvedValueOnce(null);
    vi.mocked(authenticateGuest).mockResolvedValueOnce(guest).mockResolvedValueOnce(current);
    send.mockResolvedValueOnce(new Response(null, { status: 409 }));
    expect((await open()).status).toBe(401);
    expect(authenticateGuest).toHaveBeenCalledTimes(2);
    expect(finishedNotice).not.toHaveBeenCalled();
    expect(invalidNotice).not.toHaveBeenCalled();
    expect(admit).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([
    ["original seat", seat],
    ["new reservation in the same room", { ...seat, reservationId: "next" }],
    ["seat in another room", { ...seat, roomId: crypto.randomUUID() }],
    ["unconfirmed seat", { ...seat, confirmed: false }],
  ])("T12/T17 does not return a result with a %s", async (_, current) => {
    vi.mocked(currentSeat).mockResolvedValueOnce(seat).mockResolvedValueOnce(current);
    const conflict = new Response("table conflict", { status: 409 });
    send.mockResolvedValueOnce(conflict);
    expect(await open()).toBe(conflict);
    expect(currentSeat).toHaveBeenCalledTimes(2);
    expect(authenticateGuest).toHaveBeenCalledOnce();
    expect(finishedNotice).not.toHaveBeenCalled();
    expect(invalidNotice).not.toHaveBeenCalled();
    expect(admit).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([204, 401, 403, 500, 503])(
    "T12 does not query again for an unchanged table response %i",
    async (status) => {
      const tableResponse = new Response(null, { status });
      send.mockResolvedValueOnce(tableResponse);
      expect(await open()).toBe(tableResponse);
      expect(currentSeat).toHaveBeenCalledOnce();
      expect(authenticateGuest).toHaveBeenCalledOnce();
      expect(finishedNotice).not.toHaveBeenCalled();
      expect(invalidNotice).not.toHaveBeenCalled();
      expect(admit).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["finished", settled],
    ["invalid", invalid],
  ])("T12 keeps the existing no-seat %s notification path", async (_, result) => {
    try {
      const { client, server } = fakeUpgrade();
      vi.mocked(currentSeat).mockResolvedValueOnce(null);
      if (result.kind === "invalid") vi.mocked(invalidNotice).mockResolvedValueOnce(result);
      else vi.mocked(finishedNotice).mockResolvedValueOnce({ roomId, seat: "B", result });
      const response = await open();
      expect(response.status).toBe(101);
      expect((response as Response & { webSocket?: unknown }).webSocket).toBe(client);
      expect(server.send).toHaveBeenCalledExactlyOnceWith(
        JSON.stringify({ type: "ended", result }),
      );
      expect(currentSeat).toHaveBeenCalledOnce();
      expect(authenticateGuest).toHaveBeenCalledOnce();
      expect(admit).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("T12 preserves the original conflict when there is no notice", async () => {
    vi.mocked(currentSeat).mockResolvedValueOnce(seat).mockResolvedValueOnce(null);
    const conflict = new Response("table conflict", { status: 409 });
    send.mockResolvedValueOnce(conflict);
    expect(await open()).toBe(conflict);
    expect(finishedNotice).toHaveBeenCalledExactlyOnceWith(
      env.DB,
      guest.playerId,
      roomId,
      expect.any(Number),
    );
    expect(invalidNotice).toHaveBeenCalledExactlyOnceWith(
      env.DB,
      guest.playerId,
      roomId,
      expect.any(Number),
    );
    expect(admit).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
  });

  it.each(["seat", "authentication", "finished", "invalid"])(
    "T12 fails closed on %s lookup errors without replaying the socket",
    async (failure) => {
      vi.mocked(currentSeat).mockResolvedValueOnce(seat);
      if (failure === "seat") vi.mocked(currentSeat).mockRejectedValueOnce(new Error("private"));
      else vi.mocked(currentSeat).mockResolvedValueOnce(null);
      if (failure === "authentication")
        vi.mocked(authenticateGuest)
          .mockResolvedValueOnce(guest)
          .mockRejectedValueOnce(new Error("private"));
      if (failure === "finished")
        vi.mocked(finishedNotice).mockRejectedValueOnce(new Error("private"));
      if (failure === "invalid")
        vi.mocked(invalidNotice).mockRejectedValueOnce(new Error("private"));
      send.mockResolvedValueOnce(new Response(null, { status: 409 }));
      const response = await open();
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "request_failed" });
      expect(admit).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["finished", "other player"],
    ["finished", "other room"],
    ["finished", "expired"],
    ["finished", "future"],
    ["invalid", "other player"],
    ["invalid", "other room"],
    ["invalid", "expired"],
    ["invalid", "future"],
  ])("T12 ignores a %s notice for %s using the real notice queries", async (kind, boundary) => {
    vi.useFakeTimers();
    using db = new DatabaseSync(":memory:");
    try {
      vi.setSystemTime(2_000_000);
      db.exec(`CREATE TABLE finished_notices (player_id TEXT, room_id TEXT, seat TEXT, ended_at INTEGER, result TEXT);
        CREATE TABLE invalid_notices (player_id TEXT, room_id TEXT, ended_at INTEGER, reason TEXT)`);
      const player = boundary === "other player" ? "other" : guest.playerId;
      const target = boundary === "other room" ? crypto.randomUUID() : roomId;
      const endedAt =
        boundary === "expired" ? 200_000 : boundary === "future" ? 2_000_001 : 2_000_000;
      if (kind === "finished")
        db.prepare("INSERT INTO finished_notices VALUES (?, ?, 'B', ?, ?)").run(
          player,
          target,
          endedAt,
          JSON.stringify(settled),
        );
      else
        db.prepare("INSERT INTO invalid_notices VALUES (?, ?, ?, 'bothMissing')").run(
          player,
          target,
          endedAt,
        );
      const store = sqlite(db) as unknown as D1Database;
      const actualFinished =
        await vi.importActual<typeof import("./accounts/finished.ts")>("./accounts/finished.ts");
      const actualInvalid =
        await vi.importActual<typeof import("./accounts/invalid.ts")>("./accounts/invalid.ts");
      vi.mocked(finishedNotice).mockImplementation(actualFinished.finishedNotice);
      vi.mocked(invalidNotice).mockImplementation(actualInvalid.invalidNotice);
      vi.mocked(currentSeat).mockResolvedValueOnce(seat).mockResolvedValueOnce(null);
      const conflict = new Response("table conflict", { status: 409 });
      send.mockResolvedValueOnce(conflict);
      expect(await open(protocols, origin, store)).toBe(conflict);
      expect(finishedNotice).toHaveBeenCalledExactlyOnceWith(
        store,
        guest.playerId,
        roomId,
        2_000_000,
      );
      expect(invalidNotice).toHaveBeenCalledExactlyOnceWith(
        store,
        guest.playerId,
        roomId,
        2_000_000,
      );
      expect(send).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["finished", "invalid"])(
    "T12 accepts an unexpired %s notice using the real notice queries",
    async (kind) => {
      vi.useFakeTimers();
      using db = new DatabaseSync(":memory:");
      try {
        vi.setSystemTime(2_000_000);
        db.exec(`CREATE TABLE finished_notices (player_id TEXT, room_id TEXT, seat TEXT, ended_at INTEGER, result TEXT);
          CREATE TABLE invalid_notices (player_id TEXT, room_id TEXT, ended_at INTEGER, reason TEXT)`);
        const result =
          kind === "finished" ? { ...settled, at: 200_001 } : { ...invalid, at: 200_001 };
        if (kind === "finished")
          db.prepare("INSERT INTO finished_notices VALUES (?, ?, 'B', ?, ?)").run(
            guest.playerId,
            roomId,
            result.at,
            JSON.stringify(result),
          );
        else
          db.prepare("INSERT INTO invalid_notices VALUES (?, ?, ?, 'bothMissing')").run(
            guest.playerId,
            roomId,
            result.at,
          );
        const store = sqlite(db) as unknown as D1Database;
        const actualFinished =
          await vi.importActual<typeof import("./accounts/finished.ts")>("./accounts/finished.ts");
        const actualInvalid =
          await vi.importActual<typeof import("./accounts/invalid.ts")>("./accounts/invalid.ts");
        vi.mocked(finishedNotice).mockImplementation(actualFinished.finishedNotice);
        vi.mocked(invalidNotice).mockImplementation(actualInvalid.invalidNotice);
        vi.mocked(currentSeat).mockResolvedValueOnce(seat).mockResolvedValueOnce(null);
        send.mockResolvedValueOnce(new Response(null, { status: 409 }));
        const { server } = fakeUpgrade();
        const response = await open(protocols, origin, store);
        expect(response.status).toBe(101);
        expect(server.send).toHaveBeenCalledExactlyOnceWith(
          JSON.stringify({ type: "ended", result }),
        );
        expect(send).toHaveBeenCalledOnce();
      } finally {
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    },
  );

  it("T17 待機操作は接続IDと認証済みのセッション・確定席だけを卓へ渡す", async () => {
    const connectionId = crypto.randomUUID();
    for (const type of ["ready", "leave"]) {
      const fields = { type, roomId, revision: 1 };
      expect((await post(fields)).status).toBe(400);
      expect((await post({ ...fields, connectionId: 1 })).status).toBe(400);
      expect((await post({ ...fields, connectionId, sessionGeneration: 99 })).status).toBe(400);
      vi.mocked(currentSeat).mockResolvedValueOnce({ ...seat, confirmed: false });
      expect((await post({ ...fields, connectionId })).status).toBe(409);
      send.mockResolvedValueOnce(Response.json(null));
      expect((await post({ ...fields, connectionId })).status).toBe(200);
      expect(await send.mock.lastCall![0].json()).toMatchObject({
        type,
        seat,
        revision: 1,
        connectionId,
        sessionId: guest.sessionId,
        sessionGeneration: guest.generation,
      });
    }
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("T20/T23 更新中に卓が清掃されたら解放と本人を照合し直して終了通知を返す", async () => {
    const invalid = { kind: "invalid", reason: "bothMissing", at: Date.now() } as const;
    vi.mocked(currentSeat).mockResolvedValueOnce(seat).mockResolvedValueOnce(null);
    vi.mocked(finishedNotice).mockResolvedValueOnce(null);
    vi.mocked(invalidNotice).mockResolvedValueOnce(invalid);
    send.mockResolvedValueOnce(new Response(null, { status: 409 }));
    const response = await post({ type: "refresh", roomId });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ room: null, finished: null, invalid, released: true });
    expect(authenticateGuest).toHaveBeenCalledTimes(2);
    expect(invalidNotice).toHaveBeenCalledWith(env.DB, guest.playerId, roomId, expect.any(Number));
    expect(send).toHaveBeenCalledOnce();
  });
  it("T20/T21 更新中の失効や再着席、卓の障害を席解放とみなさない", async () => {
    vi.mocked(currentSeat).mockResolvedValueOnce(seat).mockResolvedValueOnce(null);
    vi.mocked(authenticateGuest).mockResolvedValueOnce(guest).mockResolvedValueOnce(null);
    send.mockResolvedValueOnce(new Response(null, { status: 409 }));
    expect((await post({ type: "refresh" })).status).toBe(401);
    vi.mocked(currentSeat)
      .mockResolvedValueOnce(seat)
      .mockResolvedValueOnce({ ...seat, reservationId: "next" });
    send.mockResolvedValueOnce(new Response(null, { status: 409 }));
    expect((await post({ type: "refresh" })).status).toBe(409);
    send.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await post({ type: "refresh" })).status).toBe(503);
    expect(finishedNotice).not.toHaveBeenCalled();
    expect(invalidNotice).not.toHaveBeenCalled();
  });
  it("T10/T13 認証後に改名・予約された未確定席を古い名前で復元しない", async () => {
    vi.mocked(currentSeat).mockResolvedValue({ ...seat, confirmed: false });
    vi.mocked(authenticateGuest)
      .mockResolvedValueOnce(guest)
      .mockResolvedValueOnce({ ...guest, nickname: "変更後" });
    send.mockResolvedValueOnce(Response.json({ roomId }));
    expect((await post({ type: "refresh" })).status).toBe(200);
    expect(await send.mock.lastCall![0].json()).toMatchObject({ nickname: "変更後" });
    vi.mocked(authenticateGuest).mockResolvedValueOnce(guest).mockResolvedValueOnce(null);
    expect((await post({ type: "refresh" })).status).toBe(401);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("T17 復帰には招待ではなく本人の確定済み予約を使い、Cookieを転送しない", async () => {
    vi.mocked(currentSeat).mockResolvedValueOnce({ ...seat, confirmed: false });
    expect((await open()).status).toBe(403);
    expect((await open()).status).toBe(204);
    expect(getByName).toHaveBeenCalledWith(roomId);
    expect(send).toHaveBeenCalledTimes(1);
    const [forwarded] = send.mock.calls[0];
    expect(forwarded.headers.has("Cookie")).toBe(false);
    expect(forwarded.headers.has("X-Seat")).toBe(false);
    expect(forwarded.url).not.toContain(roomId);
    expect(previewRoom).not.toHaveBeenCalled();
  });
  it("T10 招待確認だけで予約せず、別セッションや余分な入力を拒否する", async () => {
    vi.mocked(previewRoom).mockResolvedValue({
      roomId,
      nickname: "親",
      expiresAt: 100,
      mode: "east",
    });
    const input = { type: "preview", invite: { code: "123456" } };
    expect((await post(input)).status).toBe(200);
    expect((await post({ ...input, seat: "A" })).status).toBe(400);
    expect((await post({ ...input, sessionId: "old" })).status).toBe(401);
    expect(previewRoom).toHaveBeenCalledTimes(1);
    expect(reserveSeat).not.toHaveBeenCalled();
    expect(getByName).not.toHaveBeenCalled();
  });
});
