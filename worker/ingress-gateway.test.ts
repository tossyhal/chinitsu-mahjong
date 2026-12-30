import { beforeEach, expect, it, vi } from "vitest";
import { verifyAuthenticationResponse } from "@simplewebauthn/server";
import { admit } from "./accounts/admission.ts";
import { consumeChallenge } from "./accounts/challenges.ts";
import { authenticateGuest } from "./accounts/guests.ts";
import { findPasskey, prepareSeatLogin } from "./accounts/passkeys.ts";
import { nextRecoveryBatch } from "./accounts/recovery.ts";
import { purgeExpired } from "./accounts/retention.ts";
import { currentSeat } from "./accounts/seats.ts";
import gateway from "./index.ts";
import { passkey, pendingDeletion } from "./passkey-gateway.ts";
import { connect, roomCommand } from "./room-gateway.ts";

vi.mock("@simplewebauthn/server", async (original) => ({
  ...(await original<typeof import("@simplewebauthn/server")>()),
  verifyAuthenticationResponse: vi.fn(),
}));
vi.mock("./accounts/admission.ts", async (original) => ({
  ...(await original<typeof import("./accounts/admission.ts")>()),
  admit: vi.fn(),
}));
vi.mock("./accounts/challenges.ts", async (original) => ({
  ...(await original<typeof import("./accounts/challenges.ts")>()),
  consumeChallenge: vi.fn(),
}));
vi.mock("./accounts/guests.ts", async (original) => ({
  ...(await original<typeof import("./accounts/guests.ts")>()),
  authenticateGuest: vi.fn(),
}));
vi.mock("./accounts/passkeys.ts", async (original) => ({
  ...(await original<typeof import("./accounts/passkeys.ts")>()),
  findPasskey: vi.fn(),
  prepareSeatLogin: vi.fn(),
}));
vi.mock("./accounts/recovery.ts", async (original) => ({
  ...(await original<typeof import("./accounts/recovery.ts")>()),
  nextRecoveryBatch: vi.fn(),
}));
vi.mock("./accounts/retention.ts", async (original) => ({
  ...(await original<typeof import("./accounts/retention.ts")>()),
  purgeExpired: vi.fn(),
}));
vi.mock("./accounts/seats.ts", async (original) => ({
  ...(await original<typeof import("./accounts/seats.ts")>()),
  currentSeat: vi.fn(),
}));

const origin = "http://localhost:8787";
const guest = {
  playerId: "player",
  nickname: "雀",
  nicknameVersion: 1,
  sessionId: "11111111-1111-4111-8111-111111111111",
  generation: 2,
  expiresAt: 100_000,
};
const seat = {
  roomId: "22222222-2222-4222-8222-222222222222",
  mode: "east",
  reservationId: "reservation",
  playerId: "player",
  seat: "A",
  expiresAt: 100_000,
  confirmed: true,
} as const;
const login = {
  playerId: guest.playerId,
  roomId: seat.roomId,
  reservationId: seat.reservationId,
  seat: seat.seat,
  generation: guest.generation,
  sessionId: guest.sessionId,
};
const db = {} as D1Database;
const send = vi.fn(async (_request: Request) => new Response(null, { status: 204 }));
const getByName = vi.fn((_roomId: string) => ({ fetch: send }));
const ctx = { exports: { GameTable: { getByName } } } as unknown as ExecutionContext;

function request(path: string, body: object) {
  return new Request(`${origin}${path}`, {
    method: "POST",
    headers: { Origin: origin, "X-Chinitsu": "1", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(admit).mockResolvedValue(true);
  vi.mocked(authenticateGuest).mockResolvedValue(guest);
  vi.mocked(currentSeat).mockResolvedValue(seat);
});

it("keeps recovery-only and authentication ahead of create mode validation", async () => {
  const limited = new Response(null, { status: 429 });
  const create = { type: "create", sessionId: guest.sessionId, mode: "invalid" };
  expect((await roomCommand(request("/api/room", create), db, ctx, limited)).status).toBe(429);
  expect(authenticateGuest).not.toHaveBeenCalled();
  vi.mocked(authenticateGuest).mockResolvedValueOnce(null);
  expect((await roomCommand(request("/api/room", create), db, ctx)).status).toBe(401);
  expect((await roomCommand(request("/api/room", create), db, ctx)).status).toBe(400);
  vi.mocked(authenticateGuest).mockClear();
  for (const input of [
    { type: "refresh", sessionId: guest.sessionId, roomId: null },
    {
      type: "ready",
      sessionId: guest.sessionId,
      roomId: seat.roomId,
      revision: 1.5,
      connectionId: crypto.randomUUID(),
    },
    {
      type: "leave",
      sessionId: guest.sessionId,
      roomId: seat.roomId,
      revision: 1,
      connectionId: "invalid",
    },
  ]) {
    expect((await roomCommand(request("/api/room", input), db, ctx)).status).toBe(400);
  }
  expect(authenticateGuest).not.toHaveBeenCalled();
  expect(getByName).not.toHaveBeenCalled();
});

it("forwards recovery, waiting actions and socket identity to their exact routes", async () => {
  const recovery = {
    roomId: seat.roomId,
    playerId: seat.playerId,
    reservationId: seat.reservationId,
  };
  vi.mocked(nextRecoveryBatch).mockResolvedValueOnce([recovery]);
  vi.mocked(purgeExpired).mockResolvedValueOnce();
  await gateway.scheduled({} as ScheduledController, { DB: db }, ctx);
  let forwarded = send.mock.lastCall![0];
  expect(forwarded.url).toBe("https://table.invalid/recover");
  expect(forwarded.method).toBe("POST");
  expect(await forwarded.text()).toBe(JSON.stringify(recovery));

  const connectionId = crypto.randomUUID();
  send.mockResolvedValueOnce(Response.json(null));
  const ready = {
    type: "ready",
    sessionId: guest.sessionId,
    roomId: seat.roomId,
    revision: 7,
    connectionId,
  };
  expect((await roomCommand(request("/api/room", ready), db, ctx)).status).toBe(200);
  forwarded = send.mock.lastCall![0];
  expect(forwarded.url).toBe("https://table.invalid/lobby");
  expect(forwarded.method).toBe("POST");
  expect(await forwarded.text()).toBe(
    JSON.stringify({
      type: "ready",
      seat,
      revision: 7,
      connectionId,
      sessionId: guest.sessionId,
      sessionGeneration: guest.generation,
    }),
  );

  const socket = new Request(`${origin}/api/socket`, {
    headers: {
      Origin: origin,
      Upgrade: "websocket",
      "Sec-WebSocket-Protocol": `chinitsu-v1, s.${guest.sessionId}, r.${seat.roomId}, g.3`,
    },
  });
  expect((await connect(socket, db, ctx)).status).toBe(204);
  forwarded = send.mock.lastCall![0];
  expect(forwarded.url).toBe("https://table.invalid/socket");
  expect(forwarded.method).toBe("GET");
  expect([...forwarded.headers]).toEqual([
    ["sec-websocket-protocol", "chinitsu-v1"],
    ["upgrade", "websocket"],
    [
      "x-table-access",
      JSON.stringify({
        playerId: guest.playerId,
        sessionId: guest.sessionId,
        sessionGeneration: guest.generation,
        expiresAt: guest.expiresAt,
        seat: seat.seat,
        reservationId: seat.reservationId,
        previous: 3,
      }),
    ],
  ]);
  expect(getByName).toHaveBeenCalledTimes(3);
  expect(getByName.mock.calls.every(([roomId]) => roomId === seat.roomId)).toBe(true);
});

it("forwards a confirmed guest deletion to the matching table without changing its wire data", async () => {
  const result = await pendingDeletion(
    request("/api/deletion", { sessionId: guest.sessionId, roomId: seat.roomId, confirmed: true }),
    db,
    ctx,
  );
  expect(result.status).toBe(202);
  expect(getByName).toHaveBeenCalledExactlyOnceWith(seat.roomId);
  const forwarded = send.mock.lastCall![0];
  expect(forwarded.url).toBe("https://table.invalid/deletion");
  expect(forwarded.method).toBe("POST");
  expect(await forwarded.text()).toBe(
    JSON.stringify({ guest, seat, type: "request", proof: null }),
  );
});

it("forwards the prepared seat login unchanged before reauthenticating the new session", async () => {
  const key = {
    id: "key",
    publicKey: new Uint8Array([1, 2]),
    counter: 3,
    userHandle: "handle",
    playerId: guest.playerId,
    generation: guest.generation,
  };
  vi.mocked(consumeChallenge).mockResolvedValue({ userHandle: null });
  vi.mocked(findPasskey).mockResolvedValue(key);
  vi.mocked(prepareSeatLogin).mockResolvedValue({ cookie: "guest=token; Path=/", login });
  vi.mocked(verifyAuthenticationResponse).mockResolvedValue({
    verified: true,
    authenticationInfo: { newCounter: 4 },
  } as Awaited<ReturnType<typeof verifyAuthenticationResponse>>);
  const result = await passkey(
    request("/api/passkey", {
      type: "login",
      sessionId: guest.sessionId,
      challenge: "a".repeat(43),
      response: {
        id: "key",
        rawId: "key",
        type: "public-key",
        clientExtensionResults: {},
        response: {
          clientDataJSON: "AA",
          authenticatorData: "AA",
          signature: "AA",
          userHandle: "handle",
        },
      },
    }),
    db,
    ctx,
  );
  expect(result.status).toBe(200);
  expect(getByName).toHaveBeenCalledExactlyOnceWith(seat.roomId);
  const forwarded = send.mock.lastCall![0];
  expect(forwarded.url).toBe("https://table.invalid/login");
  expect(forwarded.method).toBe("POST");
  expect(await forwarded.text()).toBe(JSON.stringify(login));
  expect(authenticateGuest).toHaveBeenLastCalledWith(db, "guest=token", expect.any(Number));
});
