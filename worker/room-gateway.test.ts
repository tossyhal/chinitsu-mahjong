import { beforeEach, describe, expect, it, vi } from "vitest";
import { CapacityUnavailable } from "./accounts/admission.ts";
import { authenticateGuest } from "./accounts/guests.ts";
import { finishedNotice } from "./accounts/finished.ts";
import { invalidNotice } from "./accounts/invalid.ts";
import { createRoom, currentSeat, previewRoom, reserveSeat } from "./accounts/seats.ts";
import gateway from "./index";

vi.mock("./accounts/guests.ts", () => ({ authenticateGuest: vi.fn() }));
vi.mock("./accounts/finished.ts", () => ({ finishedNotice: vi.fn() }));
vi.mock("./accounts/invalid.ts", () => ({ invalidNotice: vi.fn() }));
vi.mock("./accounts/seats.ts", () => ({
  createRoom: vi.fn(),
  currentSeat: vi.fn(),
  previewRoom: vi.fn(),
  reserveSeat: vi.fn(),
}));
vi.mock("./accounts/admission.ts", () => ({
  admit: vi.fn(async () => true),
  CapacityUnavailable: class extends Error {},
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
function open(protocol = protocols, from = origin) {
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
    env,
    ctx,
  );
}
function post(input: object) {
  return gateway.fetch(
    new Request(`${origin}/api/room`, {
      method: "POST",
      headers: { Origin: origin, "X-Chinitsu": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: guest.sessionId, ...input }),
    }),
    env,
    ctx,
  );
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(authenticateGuest).mockResolvedValue(guest);
  vi.mocked(currentSeat).mockResolvedValue(seat);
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

describe("卓への接続", () => {
  it("T12 別オリジン、別タブ、別卓、席の自己申告を拒否する", async () => {
    expect((await open(protocols, "https://other.example")).status).toBe(403);
    expect((await open(`${protocols}, A`)).status).toBe(400);
    expect(authenticateGuest).not.toHaveBeenCalled();
    expect((await open(protocols.replace(guest.sessionId, crypto.randomUUID()))).status).toBe(401);
    expect((await open(protocols.replace(roomId, crypto.randomUUID()))).status).toBe(403);
    expect(getByName).not.toHaveBeenCalled();
  });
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
