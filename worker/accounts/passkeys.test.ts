import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { URL } from "node:url";
import { authenticateGuest, createGuest, renameGuest } from "./guests.ts";
import { findPasskey, hasPasskey, loginWithPasskey, registerPasskey } from "./passkeys.ts";
import { confirmSeat, createRoom } from "./seats.ts";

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
  for (const name of ["results", "guests", "seats", "nickname-version", "room-mode", "passkeys"]) {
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
