import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createLobby,
  lobbyView,
  stepLobby,
  type Lobby,
  type LobbyEvent,
  type Member,
} from "./lobby.ts";

const host = { playerId: "host", nickname: "同じ名前", reservationId: "host-reservation" };
const guest = { playerId: "guest", nickname: "同じ名前", reservationId: "guest-reservation" };
const nextGuest = { playerId: "next", nickname: "次の人", reservationId: "next-reservation" };
const duration = 30 * 60 * 1000;

function action(type: "ready" | "leave", member: Member, revision: number): LobbyEvent {
  return { type, playerId: member.playerId, reservationId: member.reservationId, revision };
}

function join(lobby: Lobby, member = guest, at = 1) {
  return stepLobby(lobby, at, { type: "join", member });
}

function fullLobby() {
  const joined = join(createLobby("room", host, 0));
  assert.equal(joined.kind, "accepted");
  return joined.lobby;
}

test("T10 作成形式を両席と開始まで保ち、旧卓の省略値はデスマッチにする", () => {
  for (const mode of [undefined, "deathmatch", "east", "half"] as const) {
    const created = createLobby("room", host, 0, mode);
    const expected = mode ?? "deathmatch";
    assert.equal(created.mode, expected);
    const joined = join(created).lobby;
    assert.equal(lobbyView(joined, host.playerId, host.reservationId)?.mode, expected);
    assert.equal(lobbyView(joined, guest.playerId, guest.reservationId)?.mode, expected);
    const oneReady = stepLobby(joined, 10, action("ready", host, joined.revision)).lobby;
    const started = stepLobby(oneReady, 11, action("ready", guest, joined.revision));
    assert.equal(started.kind, "starting");
    assert.equal(started.lobby.mode, expected);
  }
  const { mode: _mode, ...legacy } = createLobby("old-room", host, 0);
  assert.equal(lobbyView(legacy, host.playerId, host.reservationId)?.mode, "deathmatch");
});

test("T10 作成から30分の待機卓を直列化できる", () => {
  const lobby = createLobby("room", host, 1234);
  assert.deepEqual(lobby, {
    roomId: "room",
    mode: "deathmatch",
    expiresAt: 1_801_234,
    revision: 0,
    members: { A: host, B: null },
    ready: { A: false, B: false },
    status: "waiting",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(lobby)), lobby);
  assert.notEqual(lobby.members.A, host);
});

test("T10 空席への参加だけを受け付け、同一アカウント・予約を二席に使わない", () => {
  const empty = createLobby("room", host, 0);
  for (const member of [
    host,
    { ...guest, playerId: host.playerId },
    { ...guest, reservationId: host.reservationId },
  ]) {
    assert.deepEqual(join(empty, member), { kind: "rejected", lobby: empty });
  }
  const readyHost = stepLobby(empty, 1, action("ready", host, 0));
  assert.equal(readyHost.kind, "accepted");
  const joined = join(readyHost.lobby);
  assert.equal(joined.kind, "accepted");
  assert.equal(joined.lobby.revision, 1);
  assert.deepEqual(joined.lobby.ready, { A: false, B: false });
  assert.deepEqual(joined.lobby.members, { A: host, B: guest });
  assert.notEqual(joined.lobby.members.B, guest);
  assert.equal(empty.members.B, null);
  assert.deepEqual(readyHost.lobby.ready, { A: true, B: false });

  assert.deepEqual(join(joined.lobby), { kind: "ignored", lobby: joined.lobby });
  for (const member of [
    nextGuest,
    { ...guest, reservationId: "replacement-reservation" },
    { ...guest, nickname: "別名" },
    { ...nextGuest, reservationId: guest.reservationId },
  ]) {
    assert.deepEqual(join(joined.lobby, member), { kind: "rejected", lobby: joined.lobby });
  }
});

test("T10 最後の空席への競合は受付順で一人だけを着席させる", () => {
  for (const [first, second] of [
    [guest, nextGuest],
    [nextGuest, guest],
  ]) {
    const empty = createLobby("room", host, 0);
    const accepted = join(empty, first);
    assert.equal(accepted.kind, "accepted");
    assert.deepEqual(accepted.lobby.members.B, first);
    assert.deepEqual(join(accepted.lobby, second), { kind: "rejected", lobby: accepted.lobby });
    assert.equal(empty.members.B, null);
  }
});

test("T10 同じ席構成の双方の準備は順不同で一度だけ開始する", () => {
  for (const [first, second] of [
    [host, guest],
    [guest, host],
  ]) {
    const full = fullLobby();
    const firstReady = stepLobby(full, 10, action("ready", first, full.revision));
    assert.equal(firstReady.kind, "accepted");
    assert.equal(firstReady.lobby.revision, full.revision);
    assert.deepEqual(full.ready, { A: false, B: false });
    assert.deepEqual(stepLobby(firstReady.lobby, 11, action("ready", first, full.revision)), {
      kind: "ignored",
      lobby: firstReady.lobby,
    });
    const secondReady = stepLobby(firstReady.lobby, 12, action("ready", second, full.revision));
    assert.equal(secondReady.kind, "starting");
    assert.equal(secondReady.lobby.status, "starting");
    assert.equal(secondReady.lobby.revision, full.revision);
    assert.deepEqual(secondReady.lobby.ready, { A: true, B: true });
    for (const event of [
      action("ready", second, full.revision),
      action("leave", host, full.revision),
      { type: "join", member: nextGuest } as const,
      { type: "expire" } as const,
    ]) {
      assert.deepEqual(stepLobby(secondReady.lobby, duration + 1, event), {
        kind: "ignored",
        lobby: secondReady.lobby,
      });
    }
  }
});

test("T10/T12 席交代は双方の準備を解除し、旧版と旧予約の操作を拒否する", () => {
  const full = fullLobby();
  const firstReady = stepLobby(full, 10, action("ready", host, full.revision)).lobby;
  const left = stepLobby(firstReady, 11, action("leave", guest, full.revision));
  assert.equal(left.kind, "accepted");
  assert.equal(left.lobby.revision, 2);
  assert.equal(left.lobby.members.B, null);
  assert.deepEqual(left.lobby.ready, { A: false, B: false });
  assert.deepEqual(firstReady.ready, { A: true, B: false });
  assert.equal(lobbyView(left.lobby, guest.playerId, guest.reservationId), null);

  const replacement = join(left.lobby, nextGuest, 12).lobby;
  assert.equal(replacement.revision, 3);
  for (const event of [
    action("ready", host, full.revision),
    action("leave", host, full.revision),
    action("ready", guest, replacement.revision),
    action("leave", guest, replacement.revision),
    action("ready", { ...nextGuest, reservationId: guest.reservationId }, replacement.revision),
    action("leave", { ...host, reservationId: nextGuest.reservationId }, replacement.revision),
  ]) {
    assert.deepEqual(stepLobby(replacement, 13, event), { kind: "rejected", lobby: replacement });
  }
  const replacementReady = stepLobby(
    replacement,
    13,
    action("ready", nextGuest, replacement.revision),
  );
  assert.equal(replacementReady.kind, "accepted");
  assert.equal(replacementReady.lobby.status, "waiting");
  assert.deepEqual(replacementReady.lobby.ready, { A: false, B: true });
  assert.equal(
    stepLobby(replacementReady.lobby, 14, action("ready", host, replacement.revision)).kind,
    "starting",
  );

  const samePlayerNewReservation = join(left.lobby, {
    ...guest,
    reservationId: "guest-new-reservation",
  }).lobby;
  for (const type of ["ready", "leave"] as const) {
    assert.deepEqual(
      stepLobby(
        samePlayerNewReservation,
        13,
        action(type, guest, samePlayerNewReservation.revision),
      ),
      { kind: "rejected", lobby: samePlayerNewReservation },
    );
  }
});

test("T12 未知のイベントを準備操作として扱わない", () => {
  const lobby = fullLobby();
  const readyHost = stepLobby(lobby, 10, action("ready", host, lobby.revision)).lobby;
  const unknown = {
    ...action("ready", guest, lobby.revision),
    type: "unknown",
  } as unknown as LobbyEvent;
  assert.deepEqual(stepLobby(readyHost, 11, unknown), { kind: "rejected", lobby: readyHost });
});

test("T10 部屋主の退出は削除し、開始と削除の受付順で一方だけが成立する", () => {
  const full = fullLobby();
  const oneReady = stepLobby(full, 10, action("ready", guest, full.revision)).lobby;
  const started = stepLobby(oneReady, 11, action("ready", host, full.revision));
  assert.equal(started.kind, "starting");
  assert.equal(stepLobby(started.lobby, 11, action("leave", host, full.revision)).kind, "ignored");

  const deleted = stepLobby(oneReady, 11, action("leave", host, full.revision));
  assert.equal(deleted.kind, "deleted");
  assert.equal(deleted.lobby.status, "deleted");
  assert.equal(deleted.lobby.revision, full.revision + 1);
  assert.deepEqual(deleted.lobby.ready, { A: false, B: false });
  assert.deepEqual(deleted.lobby.members, full.members);
  assert.equal(stepLobby(deleted.lobby, 11, action("ready", host, full.revision)).kind, "ignored");
  assert.equal(stepLobby(deleted.lobby, duration, { type: "expire" }).kind, "ignored");
});

test("T10/T12 在席中でも30分ちょうどに失効し、不正入力でも同じ状態へ進む", () => {
  for (const lobby of [createLobby("room", host, 0), fullLobby()]) {
    assert.deepEqual(stepLobby(lobby, duration - 1, { type: "expire" }), {
      kind: "ignored",
      lobby,
    });
    const expected = stepLobby(lobby, duration, { type: "expire" });
    assert.equal(expected.kind, "expired");
    assert.equal(expected.lobby.status, "expired");
    for (const event of [
      action("ready", { ...host, reservationId: "forged" }, lobby.revision),
      action("leave", host, lobby.revision),
      { type: "join", member: nextGuest } as const,
      { type: "expire" } as const,
    ]) {
      for (const at of [duration, duration + 1]) {
        assert.deepEqual(stepLobby(lobby, at, event), expected);
      }
      assert.deepEqual(stepLobby(expected.lobby, duration + 10, event), {
        kind: "ignored",
        lobby: expected.lobby,
      });
    }
  }
  const full = fullLobby();
  const oneReady = stepLobby(full, duration - 2, action("ready", host, full.revision)).lobby;
  assert.equal(
    stepLobby(oneReady, duration - 1, action("ready", guest, full.revision)).kind,
    "starting",
  );
  assert.equal(
    stepLobby(oneReady, duration, action("ready", guest, full.revision)).kind,
    "expired",
  );
});

test("T10 状態と参加情報を変更せず、直列化後も同じ遷移を再現する", () => {
  const lobby = createLobby("room", host, 0);
  Object.freeze(lobby.members.A);
  Object.freeze(lobby.members);
  Object.freeze(lobby.ready);
  Object.freeze(lobby);
  const member = Object.freeze({ ...guest, inviteSecret: "not-part-of-member" });
  const event = Object.freeze({ type: "join" as const, member });
  const result = stepLobby(lobby, 1, event);
  const restored = JSON.parse(JSON.stringify(lobby)) as Lobby;
  assert.deepEqual(stepLobby(restored, 1, event), result);
  assert.deepEqual(result.lobby.members.B, guest);
  assert.equal(lobby.members.B, null);
});

test("T12 待機画面DTOは本人と予約を照合し、許可項目だけを新規作成する", () => {
  const withExtra = {
    ...fullLobby(),
    inviteSecret: "must-not-leak",
    members: {
      A: { ...host, secret: "host-secret" },
      B: { ...guest, secret: "guest-secret" },
    },
    ready: { A: true, B: false, hidden: "must-not-leak" },
  };
  for (const [member, seat] of [
    [host, "A"],
    [guest, "B"],
  ] as const) {
    const view = lobbyView(withExtra, member.playerId, member.reservationId);
    assert.deepEqual(view, {
      roomId: "room",
      status: "waiting",
      mode: "deathmatch",
      expiresAt: duration,
      revision: 1,
      seat,
      names: { A: host.nickname, B: guest.nickname },
      ready: { A: true, B: false },
    });
    assert.ok(view);
    assert.notEqual(view.ready, withExtra.ready);
    view.ready.A = false;
    view.names.A = "changed";
    assert.equal(withExtra.ready.A, true);
    assert.equal(withExtra.members.A.nickname, host.nickname);
    assert.equal(JSON.stringify(view).includes("secret"), false);
  }
  for (const [playerId, reservationId] of [
    ["outsider", "other-reservation"],
    [host.playerId, guest.reservationId],
    [guest.playerId, host.reservationId],
    [host.playerId, "forged"],
    ["forged", host.reservationId],
  ]) {
    assert.equal(lobbyView(withExtra, playerId, reservationId), null);
  }
  const waiting = createLobby("room", host, 0);
  assert.equal(lobbyView(waiting, guest.playerId, guest.reservationId), null);
  assert.equal(lobbyView(waiting, host.playerId, host.reservationId)?.names.B, null);
});
