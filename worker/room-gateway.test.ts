import { beforeEach, describe, expect, it, vi } from "vitest";
import { authenticateGuest } from "./accounts/guests.ts";
import { currentSeat, previewRoom, reserveSeat } from "./accounts/seats.ts";
import gateway from "./index";

vi.mock("./accounts/guests.ts", () => ({ authenticateGuest: vi.fn() }));
vi.mock("./accounts/seats.ts", () => ({
  currentSeat: vi.fn(),
  previewRoom: vi.fn(),
  reserveSeat: vi.fn(),
}));
vi.mock("./accounts/admission.ts", () => ({ admit: vi.fn(async () => true) }));

const guest = {
  playerId: "internal",
  nickname: "雀",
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

describe("卓への接続", () => {
  it("T12 別オリジン、別タブ、別卓、席の自己申告を拒否する", async () => {
    expect((await open(protocols, "https://other.example")).status).toBe(403);
    expect((await open(`${protocols}, A`)).status).toBe(400);
    expect(authenticateGuest).not.toHaveBeenCalled();
    expect((await open(protocols.replace(guest.sessionId, crypto.randomUUID()))).status).toBe(401);
    expect((await open(protocols.replace(roomId, crypto.randomUUID()))).status).toBe(403);
    expect(getByName).not.toHaveBeenCalled();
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
    vi.mocked(previewRoom).mockResolvedValue({ roomId, nickname: "親", expiresAt: 100 });
    const input = { type: "preview", invite: { code: "123456" } };
    expect((await post(input)).status).toBe(200);
    expect((await post({ ...input, seat: "A" })).status).toBe(400);
    expect((await post({ ...input, sessionId: "old" })).status).toBe(401);
    expect(previewRoom).toHaveBeenCalledTimes(1);
    expect(reserveSeat).not.toHaveBeenCalled();
    expect(getByName).not.toHaveBeenCalled();
  });
});
