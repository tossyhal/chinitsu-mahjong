import assert from "node:assert/strict";
import { test } from "node:test";
import {
  admissionClosed,
  admissionHeader,
  deletionRequest,
  lobbyRequest,
  loginRequest,
  recoveryRequest,
  socketRequest,
  tableAccessHeader,
  tableRoute,
  tableRoutes,
} from "./ingress.ts";

const seat = {
  roomId: "room",
  mode: "east",
  reservationId: "reservation",
  playerId: "player",
  seat: "A",
  expiresAt: 100,
  confirmed: true,
} as const;
const guest = {
  playerId: "player",
  nickname: "雀",
  nicknameVersion: 1,
  sessionId: "session",
  generation: 2,
  expiresAt: 200,
};
const seatJson =
  '{"roomId":"room","mode":"east","reservationId":"reservation","playerId":"player","seat":"A","expiresAt":100,"confirmed":true}';
const guestJson =
  '{"playerId":"player","nickname":"雀","nicknameVersion":1,"sessionId":"session","generation":2,"expiresAt":200}';

async function checkPost(request: Request, path: string, body: string) {
  assert.equal(request.url, `https://table.invalid${path}`);
  assert.equal(request.method, "POST");
  assert.deepEqual([...request.headers], [["content-type", "text/plain;charset=UTF-8"]]);
  assert.equal(await request.text(), body);
}

test("all internal routes preserve the exact wire request", async () => {
  assert.deepEqual(tableRoutes, {
    recover: "/recover",
    lobby: "/lobby",
    socket: "/socket",
    login: "/login",
    deletion: "/deletion",
  });
  assert.equal(admissionHeader, "X-Chinitsu-Admission");
  assert.equal(admissionClosed, "closed");
  assert.equal(tableAccessHeader, "X-Table-Access");
  await checkPost(
    recoveryRequest({ roomId: "room", playerId: "player", reservationId: "reservation" }),
    "/recover",
    '{"roomId":"room","playerId":"player","reservationId":"reservation"}',
  );
  for (const type of ["create", "join", "refresh"] as const) {
    await checkPost(
      lobbyRequest({ type, seat, nickname: "雀" }),
      "/lobby",
      `{"type":"${type}","seat":${seatJson},"nickname":"雀"}`,
    );
  }
  for (const type of ["ready", "leave"] as const) {
    await checkPost(
      lobbyRequest({
        type,
        seat,
        revision: 7,
        connectionId: "connection",
        sessionId: "session",
        sessionGeneration: 2,
      }),
      "/lobby",
      `{"type":"${type}","seat":${seatJson},"revision":7,"connectionId":"connection","sessionId":"session","sessionGeneration":2}`,
    );
  }
  await checkPost(
    loginRequest({
      playerId: "player",
      roomId: "room",
      reservationId: "reservation",
      seat: "A",
      generation: 2,
      sessionId: "session",
    }),
    "/login",
    '{"playerId":"player","roomId":"room","reservationId":"reservation","seat":"A","generation":2,"sessionId":"session"}',
  );
  await checkPost(
    deletionRequest({ guest, seat, type: "challenge", challenge: "challenge" }),
    "/deletion",
    `{"guest":${guestJson},"seat":${seatJson},"type":"challenge","challenge":"challenge"}`,
  );
  await checkPost(
    deletionRequest({ guest, seat, type: "request", proof: null }),
    "/deletion",
    `{"guest":${guestJson},"seat":${seatJson},"type":"request","proof":null}`,
  );
  await checkPost(
    deletionRequest({
      guest,
      seat,
      type: "request",
      proof: {
        key: {
          id: "key",
          publicKey: [1, 2],
          counter: 3,
          userHandle: "handle",
          playerId: "player",
          generation: 2,
        },
        challenge: "challenge",
        newCounter: 4,
      },
    }),
    "/deletion",
    `{"guest":${guestJson},"seat":${seatJson},"type":"request","proof":{"key":{"id":"key","publicKey":[1,2],"counter":3,"userHandle":"handle","playerId":"player","generation":2},"challenge":"challenge","newCounter":4}}`,
  );
  for (const previous of [null, 0, 3]) {
    const request = socketRequest({
      playerId: "player",
      sessionId: "session",
      sessionGeneration: 2,
      expiresAt: 200,
      seat: "A",
      reservationId: "reservation",
      previous,
    });
    assert.equal(request.url, "https://table.invalid/socket");
    assert.equal(request.method, "GET");
    assert.deepEqual(
      [...request.headers],
      [
        ["sec-websocket-protocol", "chinitsu-v1"],
        ["upgrade", "websocket"],
        [
          "x-table-access",
          `{"playerId":"player","sessionId":"session","sessionGeneration":2,"expiresAt":200,"seat":"A","reservationId":"reservation","previous":${previous}}`,
        ],
      ],
    );
    assert.equal(await request.text(), "");
  }
});

test("route precedence retains the upgrade check and implicit lobby fallback", () => {
  const cases: [string, string | undefined, string][] = [
    ["/deletion", "websocket", "deletion"],
    ["/login", "websocket", "login"],
    ["/login?ignored=1", undefined, "login"],
    ["/recover", "websocket", "socket"],
    ["/anything", "websocket", "socket"],
    ["/recover", undefined, "recover"],
    ["/lobby", undefined, "lobby"],
    ["/socket", undefined, "lobby"],
    ["/recover", "WebSocket", "recover"],
    ["/anything", undefined, "lobby"],
  ];
  for (const [path, upgrade, expected] of cases) {
    const request = new Request(`https://table.invalid${path}`, {
      method: "POST",
      headers: upgrade ? { Upgrade: upgrade } : {},
    });
    assert.equal(tableRoute(request), expected);
  }
});

type Assignable<From, To> = [From] extends [To] ? true : false;
type ExpectFalse<T extends false> = T;
const invalidRequests: [
  ExpectFalse<Assignable<{ roomId: string }, Parameters<typeof recoveryRequest>[0]>>,
  ExpectFalse<
    Assignable<{ type: "create"; seat: typeof seat }, Parameters<typeof lobbyRequest>[0]>
  >,
  ExpectFalse<
    Assignable<
      { type: "ready"; seat: typeof seat; nickname: string },
      Parameters<typeof lobbyRequest>[0]
    >
  >,
  ExpectFalse<Assignable<{ playerId: string }, Parameters<typeof socketRequest>[0]>>,
  ExpectFalse<Assignable<{ playerId: string }, Parameters<typeof loginRequest>[0]>>,
  ExpectFalse<
    Assignable<
      { guest: typeof guest; seat: typeof seat; type: "challenge" },
      Parameters<typeof deletionRequest>[0]
    >
  >,
] = [false, false, false, false, false, false];

test("each constructor requires its route's own wire data", () => {
  assert.deepEqual(invalidRequests, [false, false, false, false, false, false]);
});
