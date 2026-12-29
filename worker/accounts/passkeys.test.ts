import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { URL } from "node:url";
import { authenticateGuest, createGuest, renameGuest } from "./guests.ts";
import {
  activeSeatSession,
  commitSeatLogin,
  findPasskey,
  hasPasskey,
  loginWithPasskey,
  prepareSeatLogin,
  reconcileSeatLogin,
  registerPasskey,
} from "./passkeys.ts";
import { confirmSeat, createRoom, releaseSeat, reserveSeat } from "./seats.ts";

const now = 1_800_000_000_000;
const key = {
  id: "first",
  publicKey: new Uint8Array([0, 128, 255]),
  counter: 0,
  userHandle: "a2V5",
};
const otherKey = { ...key, id: "second", userHandle: "b3RoZXI" };

function setup(path = ":memory:") {
  const db = new DatabaseSync(path);
  for (const name of [
    "results",
    "guests",
    "seats",
    "nickname-version",
    "room-mode",
    "passkeys",
    "seat-login",
    "capacity",
    "next-hand",
  ]) {
    db.exec(readFileSync(new URL(`./${name}.sql`, import.meta.url), "utf8"));
  }
  return db;
}

function sqlite(db: DatabaseSync, arrayBlob = false) {
  return {
    prepare(sql: string) {
      const statement = db.prepare(sql);
      return {
        bind(...values: SQLInputValue[]) {
          return {
            async run() {
              statement.run(...values);
            },
            async first<T>() {
              const row = statement.get(...values);
              if (!row) return null;
              if (arrayBlob && row.publicKey instanceof Uint8Array) {
                return { ...row, publicKey: Array.from(row.publicKey) } as T;
              }
              return { ...row } as T;
            },
          };
        },
      };
    },
  };
}

async function guest(store: ReturnType<typeof sqlite>, name = "雀") {
  const issued = await createGuest(store, name, now);
  assert.ok(issued);
  return { guest: issued.guest, pair: issued.cookie.split(";")[0] };
}

async function enrolled(store: ReturnType<typeof sqlite>, counter = 0) {
  const original = await guest(store);
  const result = await registerPasskey(store, original.guest, { ...key, counter }, now);
  assert.ok(result);
  const stored = await findPasskey(store, key.id);
  assert.ok(stored);
  return { guest: result.guest, pair: result.cookie.split(";")[0], stored };
}

async function seated(store: ReturnType<typeof sqlite>, counter = 0) {
  const target = await enrolled(store, counter);
  const room = await createRoom(store, target.guest, now);
  assert.ok(room);
  assert.ok(await confirmSeat(store, room.reservation));
  return { target, seat: { ...room.reservation, confirmed: true } };
}

function seatAccess(target: Awaited<ReturnType<typeof seated>>) {
  return {
    playerId: target.target.guest.playerId,
    sessionId: target.target.guest.sessionId,
    sessionGeneration: target.target.guest.generation,
    reservationId: target.seat.reservationId,
    seat: target.seat.seat,
  };
}

function interrupted(
  store: ReturnType<typeof sqlite>,
  fragment: string,
  phase: "before" | "after",
) {
  return {
    prepare(sql: string) {
      const statement = store.prepare(sql);
      return {
        bind(...values: SQLInputValue[]) {
          const query = statement.bind(...values);
          return {
            async first<T>() {
              if (sql.includes(fragment) && phase === "before")
                throw new Error("database unavailable");
              const row = await query.first<T>();
              if (sql.includes(fragment) && phase === "after") throw new Error("response lost");
              return row;
            },
          };
        },
      };
    },
  };
}

test("T13 着席中の本人のログイン準備は旧権限を維持する", async () => {
  using db = setup();
  const store = sqlite(db);
  const source = await guest(store);
  const target = await enrolled(store);
  const room = await createRoom(store, target.guest, now);
  assert.ok(room);
  assert.ok(await confirmSeat(store, room.reservation));
  const seat = { ...room.reservation, confirmed: true };
  const prepared = await prepareSeatLogin(store, source.guest, target.stored, 1, seat, now);
  assert.ok(prepared);
  assert.deepEqual(prepared.login, {
    playerId: target.guest.playerId,
    roomId: seat.roomId,
    reservationId: seat.reservationId,
    seat: seat.seat,
    generation: target.guest.generation,
    sessionId: prepared.login.sessionId,
  });
  assert.equal(await authenticateGuest(store, prepared.cookie.split(";")[0], now), null);
  assert.deepEqual(await authenticateGuest(store, source.pair, now), source.guest);
  assert.deepEqual(await authenticateGuest(store, target.pair, now), target.guest);
  assert.deepEqual(await findPasskey(store, key.id), target.stored);
});

test("T13・T17 着席先の確定はセッション交代とカウンタ更新を一括で行う", async () => {
  using db = setup();
  const store = sqlite(db);
  const source = await guest(store, "元");
  const state = await seated(store, 4);
  const oldAccess = seatAccess(state);
  const extra = db.prepare(`INSERT INTO sessions
    SELECT ?, player_id, generation, expires_at, randomblob(32) FROM sessions WHERE session_id = ?`);
  extra.run("source-extra", source.guest.sessionId);
  extra.run("target-extra", state.target.guest.sessionId);
  const prepared = await prepareSeatLogin(
    store,
    source.guest,
    state.target.stored,
    9,
    state.seat,
    now,
  );
  assert.ok(prepared);
  assert.equal(await activeSeatSession(store, oldAccess, now), true);
  const result = await commitSeatLogin(store, prepared.login, now + 1);
  assert.ok(result);
  assert.equal(result.playerId, state.target.guest.playerId);
  assert.equal(result.sessionId, prepared.login.sessionId);
  assert.equal(result.generation, state.target.guest.generation + 1);
  assert.equal((await findPasskey(store, key.id))?.counter, 9);
  assert.equal(await authenticateGuest(store, source.pair, now + 1), null);
  assert.equal(await authenticateGuest(store, state.target.pair, now + 1), null);
  assert.equal(
    Boolean(await authenticateGuest(store, prepared.cookie.split(";")[0], now + 1)),
    true,
  );
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM sessions WHERE session_id = 'source-extra'").get()?.n,
    1,
  );
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM sessions WHERE session_id = 'target-extra'").get()?.n,
    0,
  );
  assert.equal(db.prepare("SELECT count(*) AS n FROM seat_logins").get()?.n, 0);
  const newAccess = {
    ...oldAccess,
    sessionId: result.sessionId,
    sessionGeneration: result.generation,
  };
  assert.equal(await activeSeatSession(store, oldAccess, now + 1), false);
  assert.equal(await activeSeatSession(store, newAccess, now + 1), true);
  assert.equal(await activeSeatSession(store, newAccess, state.seat.expiresAt + 1), true);
  assert.equal(await commitSeatLogin(store, prepared.login, now + 2), null);
  assert.equal(await reconcileSeatLogin(store, prepared.login), "committed");
  assert.equal(await reconcileSeatLogin(store, prepared.login), "committed");
});

test("T13・T21 準備時に確定予約・本人・鍵・カウンタの不一致を拒否する", async () => {
  using db = setup();
  const store = sqlite(db);
  const state = await seated(store, 4);
  const source = await guest(store);
  for (const seat of [
    { ...state.seat, confirmed: false },
    { ...state.seat, reservationId: "different" },
    { ...state.seat, roomId: "different" },
    { ...state.seat, playerId: source.guest.playerId },
    { ...state.seat, seat: "B" as const },
  ]) {
    assert.equal(
      await prepareSeatLogin(store, source.guest, state.target.stored, 5, seat, now),
      null,
    );
  }
  for (const stale of [
    { id: "missing" },
    { publicKey: new Uint8Array([1]) },
    { userHandle: "different" },
    { counter: 3 },
    { playerId: source.guest.playerId },
    { generation: state.target.stored.generation - 1 },
  ]) {
    assert.equal(
      await prepareSeatLogin(
        store,
        source.guest,
        { ...state.target.stored, ...stale },
        5,
        state.seat,
        now,
      ),
      null,
    );
  }
  for (const counter of [0, 4, -1, 4_294_967_296, 1.5, NaN]) {
    assert.equal(
      await prepareSeatLogin(store, source.guest, state.target.stored, counter, state.seat, now),
      null,
    );
  }
  assert.equal(
    await prepareSeatLogin(store, state.target.guest, state.target.stored, 5, state.seat, now),
    null,
  );
  db.prepare("UPDATE seat_reservations SET confirmed = 0 WHERE player_id = ?").run(
    state.target.guest.playerId,
  );
  assert.equal(
    await prepareSeatLogin(store, source.guest, state.target.stored, 5, state.seat, now),
    null,
  );
  assert.equal(db.prepare("SELECT count(*) AS n FROM seat_logins").get()?.n, 0);
  assert.equal(Boolean(await authenticateGuest(store, source.pair, now)), true);
  assert.equal(Boolean(await authenticateGuest(store, state.target.pair, now)), true);
});

test("T13・T21 切替元は準備時と確定時に現セッション・期限・未着席を満たす", async () => {
  for (const phase of ["prepare", "commit"]) {
    for (const change of [
      "owner",
      "generation",
      "session-generation",
      "expired",
      "deleted",
      "player-deleted",
      "seat",
    ]) {
      using db = setup();
      const store = sqlite(db);
      const state = await seated(store);
      const source = await guest(store);
      const another = await guest(store);
      let prepared = null;
      if (phase === "commit") {
        prepared = await prepareSeatLogin(
          store,
          source.guest,
          state.target.stored,
          1,
          state.seat,
          now,
        );
        assert.ok(prepared);
      }
      switch (change) {
        case "owner":
          db.prepare("UPDATE sessions SET player_id = ? WHERE session_id = ?").run(
            another.guest.playerId,
            source.guest.sessionId,
          );
          break;
        case "generation":
          db.prepare(
            "UPDATE players SET session_generation = session_generation + 1 WHERE player_id = ?",
          ).run(source.guest.playerId);
          break;
        case "session-generation":
          db.prepare("UPDATE sessions SET generation = generation + 1 WHERE session_id = ?").run(
            source.guest.sessionId,
          );
          break;
        case "expired":
          db.prepare("UPDATE sessions SET expires_at = ? WHERE session_id = ?").run(
            now,
            source.guest.sessionId,
          );
          break;
        case "deleted":
          db.prepare("DELETE FROM sessions WHERE session_id = ?").run(source.guest.sessionId);
          break;
        case "player-deleted":
          db.prepare("DELETE FROM players WHERE player_id = ?").run(source.guest.playerId);
          break;
        case "seat":
          assert.ok(await createRoom(store, source.guest, now));
          break;
      }
      if (prepared) {
        assert.equal(await commitSeatLogin(store, prepared.login, now), null);
        assert.equal(await reconcileSeatLogin(store, prepared.login), "cancelled");
        assert.equal(await commitSeatLogin(store, prepared.login, now), null);
      } else {
        assert.equal(
          await prepareSeatLogin(store, source.guest, state.target.stored, 1, state.seat, now),
          null,
        );
      }
      assert.equal(Boolean(await authenticateGuest(store, state.target.pair, now)), true);
      assert.equal((await findPasskey(store, key.id))?.counter, 0);
    }
  }
});

test("T13・T21 準備後に先の世代・鍵・予約が変われば確定しない", async () => {
  for (const change of [
    "generation",
    "key",
    "counter",
    "handle",
    "deleted-key",
    "unconfirmed",
    "room",
    "release",
  ]) {
    using db = setup();
    const store = sqlite(db);
    const state = await seated(store);
    const source = await guest(store);
    const prepared = await prepareSeatLogin(
      store,
      source.guest,
      state.target.stored,
      1,
      state.seat,
      now,
    );
    assert.ok(prepared);
    switch (change) {
      case "generation":
        db.prepare(
          "UPDATE players SET session_generation = session_generation + 1 WHERE player_id = ?",
        ).run(state.target.guest.playerId);
        break;
      case "key":
        db.prepare("UPDATE passkeys SET public_key = ? WHERE credential_id = ?").run(
          new Uint8Array([1]),
          key.id,
        );
        break;
      case "counter":
        db.prepare("UPDATE passkeys SET counter = 2 WHERE credential_id = ?").run(key.id);
        break;
      case "handle":
        db.prepare("UPDATE passkey_users SET user_handle = ? WHERE player_id = ?").run(
          "changed",
          state.target.guest.playerId,
        );
        break;
      case "deleted-key":
        db.prepare("DELETE FROM passkeys WHERE credential_id = ?").run(key.id);
        break;
      case "unconfirmed":
        db.prepare("UPDATE seat_reservations SET confirmed = 0 WHERE player_id = ?").run(
          state.target.guest.playerId,
        );
        break;
      case "room":
        db.prepare("UPDATE seat_reservations SET room_id = ? WHERE player_id = ?").run(
          "different",
          state.target.guest.playerId,
        );
        break;
      case "release":
        assert.equal(await releaseSeat(store, state.seat), true);
        assert.equal(db.prepare("SELECT count(*) AS n FROM seat_logins").get()?.n, 0);
        assert.ok(await createRoom(store, state.target.guest, now));
        break;
    }
    const generation = db.prepare("SELECT session_generation FROM players WHERE player_id = ?");
    const before = generation.get(state.target.guest.playerId)?.session_generation;
    assert.equal(await commitSeatLogin(store, prepared.login, now), null);
    assert.equal(generation.get(state.target.guest.playerId)?.session_generation, before);
    assert.equal(Boolean(await authenticateGuest(store, source.pair, now)), true);
    if (change !== "generation")
      assert.equal(Boolean(await authenticateGuest(store, state.target.pair, now)), true);
    if (["generation", "unconfirmed", "room", "release"].includes(change)) {
      await assert.rejects(reconcileSeatLogin(store, prepared.login), /Unable to reconcile/);
    } else {
      assert.equal(await reconcileSeatLogin(store, prepared.login), "cancelled");
    }
  }
});

test("T13 B席も旧セッション期限後に復帰でき、別の交代識別子では確定しない", async () => {
  using db = setup();
  const store = sqlite(db);
  const target = await enrolled(store);
  const host = await guest(store);
  const room = await createRoom(store, host.guest, now);
  assert.ok(room);
  assert.ok(await confirmSeat(store, room.reservation));
  const reservation = await reserveSeat(
    store,
    target.guest,
    room.reservation.roomId,
    { token: room.token },
    now,
  );
  assert.ok(reservation);
  assert.ok(await confirmSeat(store, reservation));
  const seat = { ...reservation, confirmed: true };
  db.prepare("UPDATE sessions SET expires_at = ? WHERE session_id = ?").run(
    now,
    target.guest.sessionId,
  );
  const prepared = await prepareSeatLogin(store, null, target.stored, 0, seat, now);
  assert.ok(prepared);
  for (const change of [
    { playerId: "different" },
    { roomId: "different" },
    { reservationId: "different" },
    { seat: "A" as const },
    { generation: prepared.login.generation - 1 },
    { sessionId: "different" },
  ]) {
    assert.equal(await commitSeatLogin(store, { ...prepared.login, ...change }, now), null);
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM seat_logins").get()?.n, 1);
  const result = await commitSeatLogin(store, prepared.login, now);
  assert.ok(result);
  assert.equal(prepared.login.seat, "B");
  assert.equal(
    await activeSeatSession(
      store,
      {
        playerId: result.playerId,
        sessionId: result.sessionId,
        sessionGeneration: result.generation,
        reservationId: seat.reservationId,
        seat: "B",
      },
      now,
    ),
    true,
  );
});

test("T13 準備応答の消失では権限を変えず、期限後に再試行できる", async () => {
  using db = setup();
  const store = sqlite(db);
  const state = await seated(store);
  await assert.rejects(
    prepareSeatLogin(
      interrupted(store, "INSERT INTO seat_logins", "after"),
      null,
      state.target.stored,
      0,
      state.seat,
      now,
    ),
    /response lost/,
  );
  assert.equal(await prepareSeatLogin(store, null, state.target.stored, 0, state.seat, now), null);
  assert.equal(Boolean(await authenticateGuest(store, state.target.pair, now)), true);
  const prepared = await prepareSeatLogin(
    store,
    null,
    state.target.stored,
    0,
    state.seat,
    now + 5_000,
  );
  assert.ok(prepared);
  assert.ok(await commitSeatLogin(store, prepared.login, now + 5_000));
});

test("T17 期限切れの交代を置換しても古い照合は新しい交代を消さない", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "seat-logins-"));
  const path = join(dir.path, "accounts.sqlite");
  using db = setup(path);
  using otherDb = new DatabaseSync(path);
  const left = sqlite(db);
  const right = sqlite(otherDb);
  const state = await seated(left);
  const [one, two] = await Promise.all([
    prepareSeatLogin(left, null, state.target.stored, 0, state.seat, now),
    prepareSeatLogin(right, null, state.target.stored, 0, state.seat, now),
  ]);
  assert.equal(Number(Boolean(one)) + Number(Boolean(two)), 1);
  const old = one ?? two;
  assert.ok(old);
  assert.equal(await commitSeatLogin(left, old.login, now + 5_000), null);
  const next = await prepareSeatLogin(
    right,
    null,
    state.target.stored,
    0,
    state.seat,
    now + 120_000,
  );
  assert.ok(next);
  assert.equal(await reconcileSeatLogin(left, old.login), "cancelled");
  assert.equal(db.prepare("SELECT count(*) AS n FROM seat_logins").get()?.n, 1);
  assert.equal(await commitSeatLogin(left, old.login, now + 120_001), null);
  assert.ok(await commitSeatLogin(right, next.login, now + 120_001));
  assert.equal(await reconcileSeatLogin(right, next.login), "committed");
  await assert.rejects(reconcileSeatLogin(left, old.login), /Unable to reconcile/);
});

test("T17 照合と遅着確定のどちらが先でも新旧の権限を重ねない", async () => {
  for (const commitFirst of [false, true]) {
    using dir = mkdtempDisposableSync(join(tmpdir(), "seat-logins-"));
    const path = join(dir.path, "accounts.sqlite");
    using db = setup(path);
    using otherDb = new DatabaseSync(path);
    const left = sqlite(db);
    const right = sqlite(otherDb);
    const state = await seated(left);
    const prepared = await prepareSeatLogin(left, null, state.target.stored, 0, state.seat, now);
    assert.ok(prepared);
    const calls = commitFirst
      ? ([
          commitSeatLogin(left, prepared.login, now),
          reconcileSeatLogin(right, prepared.login),
        ] as const)
      : ([
          reconcileSeatLogin(right, prepared.login),
          commitSeatLogin(left, prepared.login, now),
        ] as const);
    const [first, second] = await Promise.all(calls);
    if (commitFirst) {
      assert.ok(first);
      assert.equal(second, "committed");
      assert.equal(Boolean(await authenticateGuest(left, state.target.pair, now)), false);
      assert.equal(
        Boolean(await authenticateGuest(left, prepared.cookie.split(";")[0], now)),
        true,
      );
    } else {
      assert.equal(first, "cancelled");
      assert.equal(second, null);
      assert.equal(Boolean(await authenticateGuest(left, state.target.pair, now)), true);
      assert.equal(
        Boolean(await authenticateGuest(left, prepared.cookie.split(";")[0], now)),
        false,
      );
    }
  }
});

test("T13・T21 SQLiteの発行障害は準備・旧権限・カウンタを原子的に維持する", async () => {
  using db = setup();
  const store = sqlite(db);
  const state = await seated(store);
  const source = await guest(store);
  db.exec(`CREATE TRIGGER fail_prepare AFTER INSERT ON seat_logins
           BEGIN SELECT RAISE(ABORT, 'prepare failed'); END`);
  await assert.rejects(
    prepareSeatLogin(store, source.guest, state.target.stored, 1, state.seat, now),
    /prepare failed/,
  );
  assert.equal(db.prepare("SELECT count(*) AS n FROM seat_logins").get()?.n, 0);
  assert.equal(Boolean(await authenticateGuest(store, source.pair, now)), true);
  assert.equal(Boolean(await authenticateGuest(store, state.target.pair, now)), true);
  db.exec("DROP TRIGGER fail_prepare");
  const prepared = await prepareSeatLogin(
    store,
    source.guest,
    state.target.stored,
    1,
    state.seat,
    now,
  );
  assert.ok(prepared);
  db.exec(`CREATE TRIGGER fail_seat_issue AFTER INSERT ON sessions
           BEGIN SELECT RAISE(ABORT, 'issue failed'); END`);
  await assert.rejects(commitSeatLogin(store, prepared.login, now), /issue failed/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM seat_logins").get()?.n, 1);
  assert.equal((await findPasskey(store, key.id))?.counter, 0);
  assert.equal(Boolean(await authenticateGuest(store, source.pair, now)), true);
  assert.equal(Boolean(await authenticateGuest(store, state.target.pair, now)), true);
  assert.equal(Boolean(await authenticateGuest(store, prepared.cookie.split(";")[0], now)), false);
  db.exec("DROP TRIGGER fail_seat_issue");
  assert.ok(await commitSeatLogin(store, prepared.login, now));
  assert.equal(await reconcileSeatLogin(store, prepared.login), "committed");
});

test("T17 照合の削除障害は不明として扱い、遅着確定を許したまま取消と断定しない", async () => {
  using db = setup();
  const store = sqlite(db);
  const state = await seated(store);
  const prepared = await prepareSeatLogin(store, null, state.target.stored, 0, state.seat, now);
  assert.ok(prepared);
  db.exec(`CREATE TRIGGER fail_cancel BEFORE DELETE ON seat_logins
           BEGIN SELECT RAISE(ABORT, 'delete failed'); END`);
  await assert.rejects(reconcileSeatLogin(store, prepared.login), /delete failed/);
  await assert.rejects(commitSeatLogin(store, prepared.login, now), /delete failed/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM seat_logins").get()?.n, 1);
  assert.equal(Boolean(await authenticateGuest(store, state.target.pair, now)), true);
  db.exec("DROP TRIGGER fail_cancel");
  assert.equal(await reconcileSeatLogin(store, prepared.login), "cancelled");
  assert.equal(await commitSeatLogin(store, prepared.login, now), null);
  assert.equal(await reconcileSeatLogin(store, prepared.login), "cancelled");
});

test("T17 確定応答の消失後は再起動して新セッションと予約から照合する", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "seat-logins-"));
  const path = join(dir.path, "accounts.sqlite");
  let prepared;
  {
    using db = setup(path);
    const store = sqlite(db);
    const state = await seated(store);
    prepared = await prepareSeatLogin(store, null, state.target.stored, 0, state.seat, now);
    assert.ok(prepared);
    await assert.rejects(
      commitSeatLogin(
        interrupted(store, "INSERT INTO passkey_sessions", "after"),
        prepared.login,
        now,
      ),
      /response lost/,
    );
  }
  using reopened = new DatabaseSync(path);
  const store = sqlite(reopened);
  assert.equal(await reconcileSeatLogin(store, prepared.login), "committed");
  assert.equal(await commitSeatLogin(store, prepared.login, now), null);
  assert.equal(Boolean(await authenticateGuest(store, prepared.cookie.split(";")[0], now)), true);
});

test("T17 取消後の読取障害・応答消失でも再照合して遅着確定を排除する", async () => {
  for (const [fragment, phase] of [
    ["DELETE FROM seat_logins", "after"],
    ["SELECT p.session_generation", "before"],
    ["SELECT p.session_generation", "after"],
  ] as const) {
    using db = setup();
    const store = sqlite(db);
    const state = await seated(store);
    const prepared = await prepareSeatLogin(store, null, state.target.stored, 0, state.seat, now);
    assert.ok(prepared);
    await assert.rejects(reconcileSeatLogin(interrupted(store, fragment, phase), prepared.login));
    assert.equal(await commitSeatLogin(store, prepared.login, now), null);
    assert.equal(await reconcileSeatLogin(store, prepared.login), "cancelled");
    assert.equal(Boolean(await authenticateGuest(store, state.target.pair, now)), true);
  }
});

test("T21 WS開始時は確定予約と現セッション・本人・世代・期限を検査する", async () => {
  using db = setup();
  const store = sqlite(db);
  const state = await seated(store);
  const access = seatAccess(state);
  assert.equal(await activeSeatSession(store, access, now), true);
  for (const stale of [
    { sessionId: "different" },
    { sessionGeneration: access.sessionGeneration - 1 },
    { playerId: "different" },
    { reservationId: "different" },
    { seat: "B" as const },
  ]) {
    assert.equal(await activeSeatSession(store, { ...access, ...stale }, now), false);
  }
  assert.equal(await activeSeatSession(store, access, state.target.guest.expiresAt), false);
  db.prepare("UPDATE seat_reservations SET confirmed = 0 WHERE player_id = ?").run(access.playerId);
  assert.equal(await activeSeatSession(store, access, now), false);
  db.prepare("UPDATE seat_reservations SET confirmed = 1 WHERE player_id = ?").run(access.playerId);
  db.prepare(
    "UPDATE players SET session_generation = session_generation + 1 WHERE player_id = ?",
  ).run(access.playerId);
  assert.equal(await activeSeatSession(store, access, now), false);
  db.prepare(
    "UPDATE players SET session_generation = session_generation - 1 WHERE player_id = ?",
  ).run(access.playerId);
  assert.equal(await releaseSeat(store, state.seat), true);
  assert.equal(await activeSeatSession(store, access, now), false);
});

test("T13 初回登録は本人と最新の名前を維持し、セッション世代を更新する", async () => {
  using db = setup();
  const store = sqlite(db);
  const original = await guest(store);
  const { playerId, generation } = original.guest;
  assert.equal(await hasPasskey(store, original.guest), false);
  assert.equal(await findPasskey(store, key.id), null);
  assert.equal(await renameGuest(store, original.guest, "変更", now + 1), "renamed");
  const result = await registerPasskey(store, original.guest, key, now + 2);
  assert.ok(result);
  assert.equal(await authenticateGuest(store, original.pair, now + 2), null);
  assert.notEqual(result.guest.sessionId, original.guest.sessionId);
  assert.deepEqual(result.guest, {
    ...original.guest,
    nickname: "変更",
    nicknameVersion: now + 1,
    sessionId: result.guest.sessionId,
    generation: generation + 1,
    expiresAt: original.guest.expiresAt + 2,
  });
  assert.deepEqual(
    await authenticateGuest(store, result.cookie.split(";")[0], now + 2),
    result.guest,
  );
  assert.equal(await hasPasskey(store, result.guest), true);
  for (const connection of [store, sqlite(db, true)]) {
    assert.deepEqual(await findPasskey(connection, key.id), { ...key, playerId, generation: 2 });
  }
});

test("T13 別端末から期限後に復帰し、同一IDの再ログインでも旧セッションを失効する", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "passkeys-"));
  const path = join(dir.path, "accounts.sqlite");
  {
    using db = setup(path);
    await enrolled(sqlite(db));
  }
  using reopened = new DatabaseSync(path);
  const store = sqlite(reopened);
  const stored = await findPasskey(store, key.id);
  assert.ok(stored);
  const later = now + 31 * 24 * 60 * 60 * 1000;
  const first = await loginWithPasskey(store, null, stored, 0, later);
  assert.ok(first);
  assert.equal(first.guest.playerId, stored.playerId);
  assert.equal(first.guest.generation, stored.generation + 1);
  const pair = first.cookie.split(";")[0];
  assert.deepEqual(await authenticateGuest(store, pair, later), first.guest);
  const current = await findPasskey(store, key.id);
  assert.ok(current);
  const next = await loginWithPasskey(store, first.guest, current, 9, later);
  assert.ok(next);
  assert.equal(await authenticateGuest(store, pair, later), null);
  assert.deepEqual(await authenticateGuest(store, next.cookie.split(";")[0], later), next.guest);
  assert.equal((await findPasskey(store, key.id))?.counter, 9);
});

test("T13 別IDへの切替は双方の戦績を維持し、元の当該セッションと先の全権限だけを失効する", async () => {
  using db = setup();
  const store = sqlite(db);
  const source = await guest(store, "元");
  const target = await guest(store, "先");
  db.prepare("UPDATE player_stats SET wins = 3 WHERE player_id = ?").run(source.guest.playerId);
  db.prepare("UPDATE player_stats SET losses = 7 WHERE player_id = ?").run(target.guest.playerId);
  const stats = db.prepare("SELECT * FROM player_stats ORDER BY player_id");
  const before = stats.all();
  const registered = await registerPasskey(store, target.guest, key, now);
  assert.ok(registered);
  const stored = await findPasskey(store, key.id);
  assert.ok(stored);
  const extra = db.prepare(`INSERT INTO sessions
    SELECT ?, player_id, generation, expires_at, randomblob(32) FROM sessions WHERE session_id = ?`);
  extra.run("another-source", source.guest.sessionId);
  extra.run("another-target", registered.guest.sessionId);
  const switched = await loginWithPasskey(store, source.guest, stored, 1, now);
  assert.ok(switched);
  assert.equal(switched.guest.playerId, target.guest.playerId);
  assert.equal(switched.guest.nickname, "先");
  assert.equal(await authenticateGuest(store, source.pair, now), null);
  assert.equal(await authenticateGuest(store, registered.cookie.split(";")[0], now), null);
  assert.deepEqual(
    await authenticateGuest(store, switched.cookie.split(";")[0], now),
    switched.guest,
  );
  const sessions = db.prepare("SELECT session_id FROM sessions WHERE player_id = ?");
  assert.deepEqual(
    sessions.all(source.guest.playerId).map((s) => s.session_id),
    ["another-source"],
  );
  assert.deepEqual(
    sessions.all(target.guest.playerId).map((s) => s.session_id),
    [switched.guest.sessionId],
  );
  assert.deepEqual(stats.all(), before);
});

test("T13・T21 登録済み本人、重複鍵・ハンドルへの再登録は拒否し、退会時は全鍵を消す", async () => {
  using db = setup();
  const store = sqlite(db);
  const target = await enrolled(store);
  const source = await guest(store);
  assert.ok((await registerPasskey(store, target.guest, otherKey, now)) === null);
  for (const duplicate of [
    { ...otherKey, id: key.id },
    { ...otherKey, userHandle: key.userHandle },
  ]) {
    assert.ok((await registerPasskey(store, source.guest, duplicate, now)) === null);
  }
  assert.deepEqual(await authenticateGuest(store, source.pair, now), source.guest);
  assert.deepEqual(await authenticateGuest(store, target.pair, now), target.guest);
  assert.deepEqual(await findPasskey(store, key.id), target.stored);
  db.prepare(
    "INSERT INTO passkeys (credential_id, player_id, public_key, counter) VALUES (?, ?, ?, 0)",
  ).run(otherKey.id, target.guest.playerId, otherKey.publicKey);
  assert.equal((await findPasskey(store, otherKey.id))?.userHandle, key.userHandle);
  db.prepare("DELETE FROM players WHERE player_id = ?").run(target.guest.playerId);
  assert.equal(await findPasskey(store, key.id), null);
  assert.equal(await findPasskey(store, otherKey.id), null);
  assert.equal(db.prepare("SELECT 1 FROM passkeys").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM passkey_users").get(), undefined);
  assert.ok((await loginWithPasskey(store, source.guest, target.stored, 1, now)) === null);
  assert.deepEqual(await authenticateGuest(store, source.pair, now), source.guest);
});

test("T21 登録・切替で別人の有効なセッションを流用できない", async () => {
  using db = setup();
  const store = sqlite(db);
  const target = await enrolled(store);
  const source = await guest(store);
  const another = await guest(store);
  const mixed = { ...source.guest, sessionId: another.guest.sessionId };
  assert.ok((await registerPasskey(store, mixed, otherKey, now)) === null);
  assert.ok((await loginWithPasskey(store, mixed, target.stored, 1, now)) === null);
  for (const account of [target, source, another]) {
    assert.deepEqual(await authenticateGuest(store, account.pair, now), account.guest);
  }
});

test("T21 登録・切替は元の認証後の期限切れ、世代交代、セッション失効を再検査する", async () => {
  using db = setup();
  const store = sqlite(db);
  const target = await enrolled(store);
  for (const revoke of [
    "UPDATE players SET session_generation = session_generation + 1 WHERE player_id = ?",
    "UPDATE sessions SET generation = generation + 1 WHERE player_id = ?",
    `UPDATE sessions SET expires_at = ${now} WHERE player_id = ?`,
    "DELETE FROM sessions WHERE player_id = ?",
    "DELETE FROM players WHERE player_id = ?",
  ]) {
    const source = await guest(store);
    db.prepare(revoke).run(source.guest.playerId);
    assert.ok((await registerPasskey(store, source.guest, otherKey, now)) === null);
    assert.ok((await loginWithPasskey(store, source.guest, target.stored, 1, now)) === null);
    assert.equal(await findPasskey(store, otherKey.id), null);
    assert.deepEqual(await authenticateGuest(store, target.pair, now), target.guest);
  }
});

test("T13 未確定を含む席予約が元・先のどちらにあっても登録・切替を確定しない", async () => {
  for (const side of ["source", "target"]) {
    using db = setup();
    const store = sqlite(db);
    const source = await guest(store);
    const target = await enrolled(store);
    const seated = side === "source" ? source : target;
    const room = await createRoom(store, seated.guest, now);
    assert.ok(room);
    for (const confirmed of [false, true]) {
      if (confirmed) assert.ok(await confirmSeat(store, room.reservation));
      if (side === "source") {
        assert.ok((await registerPasskey(store, source.guest, otherKey, now)) === null);
      } else {
        assert.ok((await loginWithPasskey(store, null, target.stored, 1, now)) === null);
      }
      assert.ok((await loginWithPasskey(store, source.guest, target.stored, 1, now)) === null);
      assert.deepEqual(await authenticateGuest(store, source.pair, now), source.guest);
      assert.deepEqual(await authenticateGuest(store, target.pair, now), target.guest);
      assert.deepEqual(await findPasskey(store, key.id), target.stored);
    }
  }
});

test("T21 読み取り時の鍵・ハンドル・世代・カウンタの不一致や増加しないカウンタを拒否する", async () => {
  using db = setup();
  const store = sqlite(db);
  const target = await enrolled(store, 4);
  const source = await guest(store);
  for (const stale of [
    { id: otherKey.id },
    { userHandle: otherKey.userHandle },
    { publicKey: new Uint8Array([1]) },
    { playerId: source.guest.playerId },
    { generation: 1 },
    { counter: 3 },
  ]) {
    const old = { ...target.stored, ...stale };
    assert.ok((await loginWithPasskey(store, source.guest, old, 5, now)) === null);
  }
  for (const counter of [0, 3, 4]) {
    assert.ok((await loginWithPasskey(store, source.guest, target.stored, counter, now)) === null);
  }
  assert.deepEqual(await authenticateGuest(store, source.pair, now), source.guest);
  assert.deepEqual(await authenticateGuest(store, target.pair, now), target.guest);
  assert.deepEqual(await findPasskey(store, key.id), target.stored);
});

test("T21 別接続からの同時登録・カウンタ0の同時ログインは世代ごとに1件のみ確定する", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "passkeys-"));
  const path = join(dir.path, "accounts.sqlite");
  using db = setup(path);
  using second = new DatabaseSync(path);
  const left = sqlite(db);
  const right = sqlite(second);
  const original = await guest(left);
  const registrations = await Promise.all([
    registerPasskey(left, original.guest, key, now),
    registerPasskey(right, original.guest, otherKey, now),
  ]);
  assert.equal(registrations.filter(Boolean).length, 1);
  const stored = await findPasskey(right, registrations[0] ? key.id : otherKey.id);
  assert.ok(stored);
  const logins = await Promise.all([
    loginWithPasskey(left, null, stored, 0, now),
    loginWithPasskey(right, null, stored, 0, now),
  ]);
  assert.equal(logins.filter(Boolean).length, 1);
  const winner = logins[0] ?? logins[1];
  assert.ok(winner);
  assert.equal(winner.guest.generation, 3);
  assert.deepEqual(await authenticateGuest(left, winner.cookie.split(";")[0], now), winner.guest);
});

test("T21 同じゲストからの初回登録と別IDへの切替を同時に確定しない", async () => {
  using db = setup();
  const store = sqlite(db);
  const target = await enrolled(store);
  const source = await guest(store);
  const [registration, login] = await Promise.all([
    registerPasskey(store, source.guest, otherKey, now),
    loginWithPasskey(store, source.guest, target.stored, 1, now),
  ]);
  assert.notEqual(Boolean(registration), Boolean(login));
  assert.equal(await hasPasskey(store, source.guest), Boolean(registration));
  assert.equal((await findPasskey(store, key.id))?.counter, login ? 1 : 0);
  assert.equal(await authenticateGuest(store, source.pair, now), null);
});

test("T13 末尾のセッション発行障害では鍵・世代・カウンタと切替元の失効も取り消す", async () => {
  using db = setup();
  const store = sqlite(db);
  const source = await guest(store);
  const target = await enrolled(store);
  db.exec(`CREATE TRIGGER fail_session AFTER INSERT ON sessions
           BEGIN SELECT RAISE(ABORT, 'issue failed'); END`);
  await assert.rejects(registerPasskey(store, source.guest, otherKey, now), /issue failed/);
  await assert.rejects(
    loginWithPasskey(store, source.guest, target.stored, 1, now),
    /issue failed/,
  );
  assert.deepEqual(await authenticateGuest(store, source.pair, now), source.guest);
  assert.deepEqual(await authenticateGuest(store, target.pair, now), target.guest);
  assert.deepEqual(await findPasskey(store, key.id), target.stored);
  assert.equal(await findPasskey(store, otherKey.id), null);
  db.exec("DROP TRIGGER fail_session");
  assert.ok(await registerPasskey(store, source.guest, otherKey, now));
});
