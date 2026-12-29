import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { pathToFileURL, URL } from "node:url";
import { challengeLifetime, consumeChallenge, issueChallenge } from "./challenges.ts";
import * as deletion from "./deletion.ts";
import { finishMatch, finishedNotice, type FinishedResult } from "./finished.ts";
import { authenticateGuest, createGuest, type Guest } from "./guests.ts";
import { consumeKeyChallenge, issueKeyChallenge } from "./key-management.ts";
import {
  commitSeatLogin,
  findPasskey,
  loginWithPasskey,
  prepareSeatLogin,
  reconcileSeatLogin,
  registerPasskey,
  type StoredPasskey,
} from "./passkeys.ts";
import { recordResult } from "./results.ts";
import * as retention from "./retention.ts";
import { confirmSeat, createRoom, currentSeat, releaseSeat, reserveSeat } from "./seats.ts";
import { playerStatistics } from "./statistics.ts";

const { consumeDeletionChallenge, deleteAccount, issueDeletionChallenge } = deletion;
const { purgeExpired } = retention;
const now = 1_800_000_000_000;

function migrate(db: DatabaseSync) {
  db.exec(readFileSync(new URL("./deletion.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("./pending-deletion.sql", import.meta.url), "utf8"));
}

function setup(path = ":memory:", includeDeletion = true) {
  const db = new DatabaseSync(path);
  for (const name of [
    "results",
    "guests",
    "seats",
    "admission",
    "invalid",
    "finished",
    "room-mode",
    "statistics",
    "recovery",
    "invalid-reason",
    "nickname-version",
    "passkeys",
    "challenges",
    "seat-login",
    "key-management",
  ]) {
    db.exec(readFileSync(new URL(`./${name}.sql`, import.meta.url), "utf8"));
  }
  if (includeDeletion) migrate(db);
  db.exec(readFileSync(new URL("./capacity.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("./next-hand.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("./rematch.sql", import.meta.url), "utf8"));
  return db;
}

function sqlite(db: DatabaseSync) {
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
              return row ? ({ ...row } as T) : null;
            },
            async all<T>() {
              return { results: statement.all(...values).map((row) => ({ ...row }) as T) };
            },
          };
        },
      };
    },
    async batch(statements: { run(): Promise<void> }[]) {
      for (const statement of statements) await statement.run();
    },
  };
}

type Store = ReturnType<typeof sqlite>;

async function guest(store: Store, name = "雀") {
  const account = await createGuest(store, name, now);
  assert.ok(account);
  return account;
}

async function enrolled(store: Store, id = "first", counter = 0) {
  const original = await guest(store);
  const account = await registerPasskey(
    store,
    original.guest,
    { id, publicKey: new Uint8Array([0, 128, 255]), userHandle: `handle-${id}`, counter },
    now,
  );
  assert.ok(account);
  const key = await findPasskey(store, id);
  assert.ok(key);
  return { ...account, key, original };
}

async function consumed(store: Store, owner: Guest, challenge = "deletion", time = now) {
  assert.equal(await issueDeletionChallenge(store, owner, challenge, time), true);
  assert.equal(await consumeDeletionChallenge(store, owner, challenge, time), true);
}

function proof(key: StoredPasskey, challenge = "deletion", newCounter = key.counter + 1) {
  return { key, challenge, newCounter };
}

function count(db: DatabaseSync, table: string, column: string, value: string) {
  return db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${column} = ?`).get(value)?.n;
}

const retentionChallenges = [
  "passkey_challenges",
  "key_change_challenges",
  "deletion_challenges",
] as const;

async function retentionLogin(store: Store, source: Guest, index: number) {
  const account = await enrolled(store, `retention-${index}`);
  assert.equal(await issueChallenge(store, account.guest, { challenge: "login" }, now), true);
  assert.equal(await issueKeyChallenge(store, account.guest, { type: "add" }, "manage", now), true);
  assert.equal(await issueDeletionChallenge(store, account.guest, "deletion", now), true);
  const room = await createRoom(store, account.guest, now);
  assert.ok(room);
  assert.ok(await confirmSeat(store, room.reservation));
  const prepared = await prepareSeatLogin(
    store,
    source,
    account.key,
    1,
    { ...room.reservation, confirmed: true },
    now,
  );
  assert.ok(prepared);
  return { account, reservation: room.reservation, login: prepared.login };
}

test("T13・T21 期限境界で認証行を回収し、遅着した席交代は確定しない", async () => {
  using db = setup();
  const store = sqlite(db);
  const source = await guest(store);
  const attempts = [];
  for (let i = 0; i < 3; i++) attempts.push(await retentionLogin(store, source.guest, i));
  const cutoff = now + 10_000;
  for (const [index, attempt] of attempts.entries()) {
    const expiresAt = cutoff + index - 1;
    for (const table of retentionChallenges) {
      assert.equal(
        db
          .prepare(`UPDATE ${table} SET expires_at = ? WHERE binding = ?`)
          .run(expiresAt, attempt.account.guest.sessionId).changes,
        1,
      );
    }
    assert.equal(
      db
        .prepare("UPDATE seat_logins SET expires_at = ? WHERE reservation_id = ?")
        .run(expiresAt, attempt.reservation.reservationId).changes,
      1,
    );
  }

  await purgeExpired(store, cutoff);
  for (const [index, attempt] of attempts.entries()) {
    const expected = index === 2 ? 1 : 0;
    for (const table of retentionChallenges) {
      assert.equal(count(db, table, "binding", attempt.account.guest.sessionId), expected, table);
    }
    assert.equal(
      count(db, "seat_logins", "reservation_id", attempt.reservation.reservationId),
      expected,
    );
  }
  const receivedBeforeExpiry = cutoff - 2;
  for (const attempt of attempts.slice(0, 2)) {
    assert.equal(await commitSeatLogin(store, attempt.login, receivedBeforeExpiry), null);
    assert.equal(await reconcileSeatLogin(store, attempt.login), "cancelled");
  }
  for (const { account, reservation } of attempts) {
    const authenticated = await authenticateGuest(store, account.cookie.split(";")[0], cutoff);
    assert.equal(authenticated?.sessionId === account.guest.sessionId, true);
    assert.deepEqual(await currentSeat(store, account.guest.playerId), {
      ...reservation,
      confirmed: true,
    });
  }
  const authenticated = await authenticateGuest(store, source.cookie.split(";")[0], cutoff);
  assert.equal(authenticated?.sessionId === source.guest.sessionId, true);
  assert.ok(await commitSeatLogin(store, attempts[2].login, cutoff));
});

test("T13・T21 認証行は1回あたり表ごとに最大32件ずつ回収する", async () => {
  using db = setup();
  const store = sqlite(db);
  const source = await guest(store);
  for (let i = 0; i < 33; i++) await retentionLogin(store, source.guest, i);
  const tables = [...retentionChallenges, "seat_logins"];
  for (const table of tables) db.prepare(`UPDATE ${table} SET expires_at = ?`).run(now);
  db.exec(readFileSync(new URL("./retention.sql", import.meta.url), "utf8"));
  for (const remaining of [1, 0]) {
    await purgeExpired(store, now);
    for (const table of tables)
      assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, remaining, table);
  }
});

test("T13 未登録の未着席本人を削除し旧セッションを拒否する", async () => {
  using db = setup();
  const store = sqlite(db);
  const account = await guest(store);
  assert.equal(await issueDeletionChallenge(store, account.guest, "x", now), false);
  assert.equal(await deleteAccount(store, account.guest, null, now), true);
  assert.equal(await authenticateGuest(store, account.cookie.split(";")[0], now), null);
  assert.equal(count(db, "player_stats", "player_id", account.guest.playerId), 0);
  assert.equal(await deleteAccount(store, account.guest, null, now), false);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
});

test("T21 移行0016の前にはゲストの戦績を残して本人だけを削除しない", async () => {
  using db = setup(":memory:", false);
  const store = sqlite(db);
  const account = await guest(store);
  await assert.rejects(deleteAccount(store, account.guest, null, now), /no such table/);
  assert.ok(await authenticateGuest(store, account.cookie.split(";")[0], now));
  assert.ok(await playerStatistics(store, account.guest, now));
  migrate(db);
  assert.equal(await deleteAccount(store, account.guest, null, now), true);
  assert.equal(count(db, "player_stats", "player_id", account.guest.playerId), 0);
});

test("T13 0016・0017移行は既存の鍵と戦績を維持し、以降の削除でのみ消す", async () => {
  using db = setup(":memory:", false);
  const store = sqlite(db);
  const account = await enrolled(store);
  db.prepare("UPDATE player_stats SET wins = 3 WHERE player_id = ?").run(account.guest.playerId);
  migrate(db);
  assert.equal((await playerStatistics(store, account.guest, now))?.overall.wins, 3);
  assert.deepEqual(await findPasskey(store, account.key.id), account.key);
  await consumed(store, account.guest);
  assert.equal(await deleteAccount(store, account.guest, proof(account.key), now), true);
  assert.equal(await findPasskey(store, account.key.id), null);
  assert.equal(count(db, "player_stats", "player_id", account.guest.playerId), 0);
});

test("T21 退会専用チャレンジは他用途・本人・世代・期限と再発行を区別する", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "deletion-challenge-"));
  const path = join(dir.path, "accounts.sqlite");
  using db = setup(path);
  using secondDb = new DatabaseSync(path);
  const left = sqlite(db);
  const right = sqlite(secondDb);
  const account = await enrolled(left);
  const other = await enrolled(left, "other");
  const change = { type: "add" } as const;
  assert.equal(await issueChallenge(left, account.guest, { challenge: "login" }, now), true);
  assert.equal(await issueKeyChallenge(left, account.guest, change, "management", now), true);
  assert.equal(await issueDeletionChallenge(left, account.guest, "", now), false);
  assert.equal(await issueDeletionChallenge(left, account.original.guest, "old", now), false);
  assert.equal(await issueDeletionChallenge(left, account.guest, "deletion", now), true);
  assert.equal(await consumeDeletionChallenge(left, account.guest, "login", now), false);
  assert.equal(await consumeDeletionChallenge(left, account.guest, "management", now), false);
  assert.equal(await consumeChallenge(left, account.guest, "login", "deletion", now), null);
  assert.equal(await consumeKeyChallenge(left, account.guest, change, "deletion", now), false);
  assert.equal(await consumeDeletionChallenge(left, other.guest, "deletion", now), false);
  assert.equal(
    await consumeDeletionChallenge(left, { ...account.guest, generation: 1 }, "deletion", now),
    false,
  );
  assert.equal(
    await consumeDeletionChallenge(
      left,
      { ...account.guest, sessionId: other.guest.sessionId },
      "deletion",
      now,
    ),
    false,
  );
  assert.equal(await consumeDeletionChallenge(left, account.guest, "deletion", now - 1), false);
  assert.equal(await issueDeletionChallenge(left, account.guest, "next", now + 2_999), false);
  assert.equal(await issueDeletionChallenge(left, account.guest, "next", now + 3_000), true);
  assert.equal(await consumeDeletionChallenge(left, account.guest, "deletion", now + 3_000), false);
  const outcomes = await Promise.all([
    consumeDeletionChallenge(left, account.guest, "next", now + 3_000),
    consumeDeletionChallenge(right, account.guest, "next", now + 3_000),
  ]);
  assert.equal(outcomes.filter(Boolean).length, 1);
  assert.equal(await issueDeletionChallenge(left, account.guest, "next", now + 6_000), false);
  assert.equal(await issueDeletionChallenge(left, account.guest, "expires", now + 6_000), true);
  assert.equal(
    await consumeDeletionChallenge(left, account.guest, "expires", now + 126_000),
    false,
  );
  assert.equal(await issueDeletionChallenge(left, account.guest, "valid", now + 126_000), true);
  assert.equal(await consumeDeletionChallenge(left, account.guest, "valid", now + 245_999), true);
  assert.ok(await consumeChallenge(left, account.guest, "login", "login", now));
  assert.equal(await consumeKeyChallenge(left, account.guest, change, "management", now), true);
});

test("T21 戦績反映待ちのチャレンジは本人の確定済み予約に限定する", async () => {
  using db = setup();
  const store = sqlite(db);
  const account = await enrolled(store);
  const room = await createRoom(store, account.guest, now);
  assert.ok(room);
  const id = room.reservation.reservationId;
  assert.equal(await issueDeletionChallenge(store, account.guest, "pending", now, id), false);
  assert.ok(await confirmSeat(store, room.reservation));
  assert.equal(await issueDeletionChallenge(store, account.guest, "pending", now, id), true);
  assert.equal(await consumeDeletionChallenge(store, account.guest, "pending", now), false);
  assert.equal(
    await consumeDeletionChallenge(store, account.guest, "pending", now, "other"),
    false,
  );
  assert.equal(await consumeDeletionChallenge(store, account.guest, "pending", now, id), true);
  assert.equal(await consumeDeletionChallenge(store, account.guest, "pending", now, id), false);
});

test("T13・T20・T21 戦績反映待ちの申請は認証を失効し終了通知まで本人と席を残す", async () => {
  using db = setup();
  const store = sqlite(db);
  const alice = await guest(store);
  const bob = await guest(store, "西");
  const room = await createRoom(store, alice.guest, now);
  assert.ok(room);
  assert.ok(await confirmSeat(store, room.reservation));
  const joined = await reserveSeat(
    store,
    bob.guest,
    room.reservation.roomId,
    { token: room.token },
    now,
  );
  assert.ok(joined);
  assert.ok(await confirmSeat(store, joined));
  assert.equal(
    await deletion.requestDeletion(store, alice.guest, null, room.reservation.reservationId, now),
    true,
  );
  assert.equal(await authenticateGuest(store, alice.cookie.split(";")[0], now), null);
  assert.equal(count(db, "players", "player_id", alice.guest.playerId), 1);
  assert.equal(count(db, "player_stats", "player_id", alice.guest.playerId), 1);
  assert.equal(count(db, "seat_reservations", "player_id", alice.guest.playerId), 1);
  assert.equal(await createRoom(store, alice.guest, now), null);
  await assert.rejects(releaseSeat(store, room.reservation), /matching finished notice/);
  const members = {
    A: { playerId: alice.guest.playerId, reservationId: room.reservation.reservationId },
    B: { playerId: bob.guest.playerId, reservationId: joined.reservationId },
  };
  const result: FinishedResult = {
    kind: "settled",
    loser: "A",
    at: now,
    points: { A: 80_000, B: 120_000 },
    wins: { A: 0, B: 1 },
    chombos: { A: 0, B: 0 },
    durationMs: 30_000,
  };
  await finishMatch(store, room.reservation.roomId, "pending-match", members, result, "east");
  assert.equal(count(db, "players", "player_id", alice.guest.playerId), 0);
  assert.equal(count(db, "player_stats", "player_id", alice.guest.playerId), 0);
  assert.equal(count(db, "pending_deletions", "player_id", alice.guest.playerId), 0);
  assert.equal(count(db, "seat_reservations", "player_id", alice.guest.playerId), 0);
  assert.equal((await playerStatistics(store, bob.guest, now))?.overall.wins, 1);
  await finishMatch(store, room.reservation.roomId, "pending-match", members, result, "east");
  assert.equal((await playerStatistics(store, bob.guest, now))?.overall.wins, 1);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
});

test("T13・T21 予約ごとの鍵一覧と証明は別用途・別予約へ使い回せない", async () => {
  using db = setup();
  const store = sqlite(db);
  const account = await enrolled(store);
  const other = await enrolled(store, "other");
  await consumed(store, account.guest, "unseated");
  const room = await createRoom(store, account.guest, now);
  assert.ok(room);
  const id = room.reservation.reservationId;
  assert.deepEqual(await deletion.deletionKeys(store, account.guest, id, now), []);
  assert.equal(await deletion.requestDeletion(store, account.guest, null, id, now), false);
  assert.ok(await confirmSeat(store, room.reservation));
  assert.deepEqual(await deletion.deletionKeys(store, account.guest, id, now), [
    { id: account.key.id },
  ]);
  assert.deepEqual(await deletion.deletionKeys(store, account.guest, "other", now), []);
  assert.deepEqual(await deletion.deletionKeys(store, account.guest, "", now), []);
  assert.equal(await issueDeletionChallenge(store, account.guest, "empty", now, ""), false);
  assert.equal(await consumeDeletionChallenge(store, account.guest, "pending", now, ""), false);
  assert.deepEqual(await deletion.deletionKeys(store, other.guest, id, now), []);
  assert.deepEqual(await deletion.deletionKeys(store, account.original.guest, id, now), []);
  assert.deepEqual(
    await deletion.deletionKeys(store, account.guest, id, account.guest.expiresAt),
    [],
  );
  assert.equal(
    await deletion.requestDeletion(store, account.guest, proof(account.key, "unseated"), id, now),
    false,
  );
  assert.equal(await deletion.requestDeletion(store, account.guest, null, id, now), false);
  assert.equal(
    await issueDeletionChallenge(store, account.guest, "pending", now + 3_000, id),
    true,
  );
  assert.equal(
    await deletion.requestDeletion(
      store,
      account.guest,
      proof(account.key, "pending"),
      id,
      now + 3_000,
    ),
    false,
  );
  assert.equal(
    await consumeDeletionChallenge(store, account.guest, "pending", now + 3_000, id),
    true,
  );
  for (const key of [
    { ...account.key, id: other.key.id },
    { ...account.key, playerId: other.guest.playerId },
    { ...account.key, generation: account.key.generation + 1 },
    { ...account.key, publicKey: new Uint8Array([1]) },
    { ...account.key, userHandle: other.key.userHandle },
    { ...account.key, counter: 1 },
  ]) {
    assert.equal(
      await deletion.requestDeletion(
        store,
        account.guest,
        proof(key, "pending", 2),
        id,
        now + 3_000,
      ),
      false,
    );
  }
  for (const counter of [-1, 1.5, NaN, 4_294_967_296]) {
    assert.equal(
      await deletion.requestDeletion(
        store,
        account.guest,
        proof(account.key, "pending", counter),
        id,
        now + 3_000,
      ),
      false,
    );
  }
  assert.equal(
    await deletion.requestDeletion(
      store,
      account.guest,
      proof(account.key, "pending"),
      "other",
      now + 3_000,
    ),
    false,
  );
  assert.ok(await releaseSeat(store, room.reservation));
  assert.equal(
    await deleteAccount(store, account.guest, proof(account.key, "pending"), now + 3_000),
    false,
  );
  assert.equal(
    await deletion.requestDeletion(
      store,
      account.guest,
      proof(account.key, "pending"),
      id,
      now + 3_000,
    ),
    false,
  );
  const next = await createRoom(store, account.guest, now + 3_000);
  assert.ok(next);
  assert.ok(await confirmSeat(store, next.reservation));
  assert.equal(
    await deletion.requestDeletion(
      store,
      account.guest,
      proof(account.key, "pending"),
      next.reservation.reservationId,
      now + 3_000,
    ),
    false,
  );
  assert.ok(await findPasskey(store, account.key.id));
  assert.equal(count(db, "pending_deletions", "player_id", account.guest.playerId), 0);
});

test("T21 申請では常時0の鍵と期限直前の予約付き証明も受け付ける", async () => {
  using db = setup();
  const store = sqlite(db);
  const account = await enrolled(store);
  const room = await createRoom(store, account.guest, now);
  assert.ok(room);
  assert.ok(await confirmSeat(store, room.reservation));
  const id = room.reservation.reservationId;
  assert.equal(await issueDeletionChallenge(store, account.guest, "pending", now, id), true);
  assert.equal(await consumeDeletionChallenge(store, account.guest, "pending", now, id), true);
  assert.equal(
    await deletion.requestDeletion(
      store,
      account.guest,
      proof(account.key, "pending", 0),
      id,
      now + 119_999,
    ),
    true,
  );
  assert.equal(await findPasskey(store, account.key.id), null);
  assert.equal(count(db, "pending_deletions", "player_id", account.guest.playerId), 1);
});

test("T21 申請時に本人・予約・鍵・消費済みチャレンジを再照合する", async () => {
  for (const revoke of [
    "generation",
    "session",
    "session-expired",
    "seat-released",
    "seat-unconfirmed",
    "key",
    "user",
    "counter",
    "challenge-reissued",
    "challenge-expired",
  ] as const) {
    using db = setup();
    const store = sqlite(db);
    const account = await enrolled(store, "first", 7);
    const room = await createRoom(store, account.guest, now);
    assert.ok(room);
    assert.ok(await confirmSeat(store, room.reservation));
    const id = room.reservation.reservationId;
    assert.equal(await issueDeletionChallenge(store, account.guest, "pending", now, id), true);
    assert.equal(await consumeDeletionChallenge(store, account.guest, "pending", now, id), true);
    let time = now;
    if (revoke === "generation")
      db.prepare(
        "UPDATE players SET session_generation = session_generation + 1 WHERE player_id = ?",
      ).run(account.guest.playerId);
    if (revoke === "session")
      db.prepare("DELETE FROM sessions WHERE session_id = ?").run(account.guest.sessionId);
    if (revoke === "session-expired")
      db.prepare("UPDATE sessions SET expires_at = ? WHERE session_id = ?").run(
        now,
        account.guest.sessionId,
      );
    if (revoke === "seat-released") assert.ok(await releaseSeat(store, room.reservation));
    if (revoke === "seat-unconfirmed")
      db.prepare("UPDATE seat_reservations SET confirmed = 0 WHERE player_id = ?").run(
        account.guest.playerId,
      );
    if (revoke === "key")
      db.prepare("DELETE FROM passkeys WHERE credential_id = ?").run(account.key.id);
    if (revoke === "user")
      db.prepare("DELETE FROM passkey_users WHERE player_id = ?").run(account.guest.playerId);
    if (revoke === "counter")
      db.prepare("UPDATE passkeys SET counter = 8 WHERE credential_id = ?").run(account.key.id);
    if (revoke === "challenge-reissued") {
      time += 3_000;
      assert.equal(
        await issueDeletionChallenge(store, account.guest, "replacement", time, id),
        true,
      );
    }
    if (revoke === "challenge-expired") time += 120_000;
    assert.equal(
      await deletion.requestDeletion(store, account.guest, proof(account.key, "pending"), id, time),
      false,
      revoke,
    );
    assert.equal(count(db, "players", "player_id", account.guest.playerId), 1, revoke);
    assert.equal(count(db, "pending_deletions", "player_id", account.guest.playerId), 0, revoke);
  }
});

test("T21 申請の失効は原子的で、本人を送信元または対象とする遅着ログインを拒否する", async () => {
  using db = setup();
  const store = sqlite(db);
  const alice = await enrolled(store);
  const target = await enrolled(store, "target");
  const unrelated = await enrolled(store, "unrelated");
  assert.equal(await issueChallenge(store, alice.guest, { challenge: "login" }, now), true);
  assert.equal(await issueKeyChallenge(store, alice.guest, { type: "add" }, "manage", now), true);
  const targetRoom = await createRoom(store, target.guest, now);
  const unrelatedRoom = await createRoom(store, unrelated.guest, now);
  assert.ok(targetRoom && unrelatedRoom);
  assert.ok(await confirmSeat(store, targetRoom.reservation));
  assert.ok(await confirmSeat(store, unrelatedRoom.reservation));
  const outgoing = await prepareSeatLogin(
    store,
    alice.guest,
    target.key,
    1,
    { ...targetRoom.reservation, confirmed: true },
    now,
  );
  const untouched = await prepareSeatLogin(
    store,
    null,
    unrelated.key,
    1,
    { ...unrelatedRoom.reservation, confirmed: true },
    now,
  );
  assert.ok(outgoing && untouched);
  const room = await createRoom(store, alice.guest, now);
  assert.ok(room);
  assert.ok(await confirmSeat(store, room.reservation));
  const incoming = await prepareSeatLogin(
    store,
    null,
    alice.key,
    1,
    { ...room.reservation, confirmed: true },
    now,
  );
  assert.ok(incoming);
  db.prepare(`INSERT INTO sessions (session_id, player_id, generation, expires_at, token_hash)
    SELECT 'other-session', player_id, generation, expires_at, randomblob(32)
    FROM sessions WHERE session_id = ?`).run(alice.guest.sessionId);
  const otherSession = { ...alice.guest, sessionId: "other-session" };
  assert.equal(
    await issueDeletionChallenge(
      store,
      otherSession,
      "other-tab",
      now,
      room.reservation.reservationId,
    ),
    true,
  );
  assert.equal(
    await issueDeletionChallenge(
      store,
      alice.guest,
      "pending",
      now,
      room.reservation.reservationId,
    ),
    true,
  );
  assert.equal(
    await consumeDeletionChallenge(
      store,
      alice.guest,
      "pending",
      now,
      room.reservation.reservationId,
    ),
    true,
  );
  const request = () =>
    deletion.requestDeletion(
      store,
      alice.guest,
      proof(alice.key, "pending"),
      room.reservation.reservationId,
      now,
    );
  db.exec(
    "CREATE TRIGGER fail_revocation BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'injected revocation failure'); END",
  );
  await assert.rejects(request(), /injected revocation failure/);
  assert.equal(count(db, "pending_deletions", "player_id", alice.guest.playerId), 0);
  assert.equal(count(db, "sessions", "player_id", alice.guest.playerId), 2);
  assert.equal(count(db, "seat_logins", "source_player_id", alice.guest.playerId), 1);
  assert.equal(count(db, "seat_logins", "player_id", alice.guest.playerId), 1);
  assert.deepEqual(await findPasskey(store, alice.key.id), alice.key);
  assert.equal(count(db, "passkey_challenges", "player_id", alice.guest.playerId), 1);
  assert.equal(count(db, "key_change_challenges", "player_id", alice.guest.playerId), 1);
  db.exec("DROP TRIGGER fail_revocation");
  assert.equal(await request(), true);
  for (const table of [
    "sessions",
    "passkey_users",
    "passkeys",
    "passkey_slots",
    "passkey_slot_sequence",
    "passkey_challenges",
    "key_change_challenges",
    "deletion_challenges",
  ]) {
    assert.equal(count(db, table, "player_id", alice.guest.playerId), 0, table);
  }
  assert.equal(count(db, "seat_logins", "source_player_id", alice.guest.playerId), 0);
  assert.equal(count(db, "seat_logins", "player_id", alice.guest.playerId), 0);
  assert.equal(count(db, "players", "player_id", alice.guest.playerId), 1);
  assert.equal(count(db, "player_stats", "player_id", alice.guest.playerId), 1);
  assert.equal(count(db, "seat_reservations", "player_id", alice.guest.playerId), 1);
  assert.equal(
    db
      .prepare("SELECT session_generation FROM players WHERE player_id = ?")
      .get(alice.guest.playerId)?.session_generation,
    alice.guest.generation,
  );
  assert.equal(await authenticateGuest(store, alice.cookie.split(";")[0], now), null);
  assert.equal(await loginWithPasskey(store, null, alice.key, 1, now), null);
  assert.equal(
    await prepareSeatLogin(
      store,
      null,
      alice.key,
      1,
      { ...room.reservation, confirmed: true },
      now,
    ),
    null,
  );
  assert.equal(await commitSeatLogin(store, incoming.login, now), null);
  assert.equal(await reconcileSeatLogin(store, incoming.login), "cancelled");
  assert.equal(await commitSeatLogin(store, outgoing.login, now), null);
  assert.ok(await commitSeatLogin(store, untouched.login, now));
  assert.ok(await findPasskey(store, target.key.id));
  assert.equal(await request(), false);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
});

test("T20・T21・T22 一人または二人の申請は反映・解放の障害から重複なく復旧する", async () => {
  for (const recursive of ["OFF", "ON"] as const) {
    for (const applicants of [1, 2]) {
      using db = setup();
      db.exec(`PRAGMA recursive_triggers = ${recursive}`);
      const store = sqlite(db);
      const alice = await guest(store);
      const bob = await guest(store, "西");
      const room = await createRoom(store, alice.guest, now);
      assert.ok(room);
      assert.ok(await confirmSeat(store, room.reservation));
      const joined = await reserveSeat(
        store,
        bob.guest,
        room.reservation.roomId,
        { token: room.token },
        now,
      );
      assert.ok(joined);
      assert.ok(await confirmSeat(store, joined));
      db.prepare(`INSERT INTO finished_notices (player_id, room_id, reservation_id, seat, ended_at, result)
        VALUES (?, ?, 'old-reservation', 'A', ?, '{}')`).run(
        alice.guest.playerId,
        room.reservation.roomId,
        now - 1,
      );
      assert.equal(
        await deletion.requestDeletion(
          store,
          alice.guest,
          null,
          room.reservation.reservationId,
          now,
        ),
        true,
      );
      if (applicants === 2)
        assert.equal(
          await deletion.requestDeletion(store, bob.guest, null, joined.reservationId, now),
          true,
        );
      await assert.rejects(releaseSeat(store, room.reservation), /matching finished notice/);
      const members = {
        A: { playerId: alice.guest.playerId, reservationId: room.reservation.reservationId },
        B: { playerId: bob.guest.playerId, reservationId: joined.reservationId },
      };
      const result: FinishedResult = {
        kind: "settled",
        loser: "A",
        at: now,
        points: { A: 80_000, B: 120_000 },
        wins: { A: 0, B: 1 },
        chombos: { A: 0, B: 0 },
        durationMs: 30_000,
      };
      const finish = () =>
        finishMatch(store, room.reservation.roomId, "match", members, result, "east");
      db.exec(
        "CREATE TRIGGER fail_result BEFORE INSERT ON result_receipts BEGIN SELECT RAISE(ABORT, 'result failure'); END",
      );
      await assert.rejects(finish(), /result failure/);
      assert.equal(db.prepare("SELECT count(*) n FROM result_receipts").get()?.n, 0);
      assert.equal(db.prepare("SELECT count(*) n FROM seat_reservations").get()?.n, 2);
      assert.equal(db.prepare("SELECT count(*) n FROM pending_deletions").get()?.n, applicants);
      db.exec("DROP TRIGGER fail_result");
      db.exec(
        "CREATE TRIGGER fail_completion BEFORE DELETE ON players BEGIN SELECT RAISE(ABORT, 'completion failure'); END",
      );
      await assert.rejects(finish(), /completion failure/);
      assert.equal(db.prepare("SELECT count(*) n FROM result_receipts").get()?.n, 1);
      assert.equal(db.prepare("SELECT count(*) n FROM seat_reservations").get()?.n, 2);
      assert.equal(db.prepare("SELECT count(*) n FROM pending_deletions").get()?.n, applicants);
      assert.equal(db.prepare("SELECT count(*) n FROM finished_notices").get()?.n, 1);
      assert.equal(
        db.prepare("SELECT wins FROM player_stats WHERE player_id = ?").get(bob.guest.playerId)
          ?.wins,
        1,
      );
      db.exec("DROP TRIGGER fail_completion");
      await finish();
      assert.equal(db.prepare("SELECT count(*) n FROM seat_reservations").get()?.n, 0);
      assert.equal(db.prepare("SELECT count(*) n FROM pending_deletions").get()?.n, 0);
      assert.equal(db.prepare("SELECT count(*) n FROM players").get()?.n, 2 - applicants);
      assert.equal(db.prepare("SELECT count(*) n FROM player_stats").get()?.n, 2 - applicants);
      assert.equal(db.prepare("SELECT count(*) n FROM finished_notices").get()?.n, 2 - applicants);
      assert.equal(db.prepare("SELECT count(*) n FROM rematch_offers").get()?.n, 0);
      if (applicants === 1)
        assert.equal((await playerStatistics(store, bob.guest, now))?.overall.wins, 1);
      await finish();
      assert.equal(db.prepare("SELECT count(*) n FROM result_receipts").get()?.n, 1);
      if (applicants === 1)
        assert.equal((await playerStatistics(store, bob.guest, now))?.overall.wins, 1);
      await assert.rejects(
        finishMatch(
          store,
          room.reservation.roomId,
          "match",
          members,
          { ...result, durationMs: 1 },
          "east",
        ),
      );
      assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
    }
  }
});

test("T20・T21 申請後は終了通知の予約・卓・席のいずれかが違えば解放を拒否する", async () => {
  using db = setup();
  const store = sqlite(db);
  const account = await guest(store);
  const room = await createRoom(store, account.guest, now);
  assert.ok(room);
  assert.ok(await confirmSeat(store, room.reservation));
  const { roomId, reservationId } = room.reservation;
  assert.equal(
    await deletion.requestDeletion(store, account.guest, null, reservationId, now),
    true,
  );
  await assert.rejects(releaseSeat(store, room.reservation), /matching finished notice/);
  for (const [noticeRoom, noticeReservation, seat] of [
    ["other-room", reservationId, "A"],
    [roomId, "other-reservation", "A"],
    [roomId, reservationId, "B"],
  ]) {
    db.prepare(`INSERT OR REPLACE INTO finished_notices
      (player_id, room_id, reservation_id, seat, ended_at, result) VALUES (?, ?, ?, ?, ?, '{}')`).run(
      account.guest.playerId,
      noticeRoom,
      noticeReservation,
      seat,
      now,
    );
    await assert.rejects(releaseSeat(store, room.reservation), /matching finished notice/);
    assert.equal(count(db, "players", "player_id", account.guest.playerId), 1);
    assert.equal(count(db, "pending_deletions", "player_id", account.guest.playerId), 1);
    assert.equal(count(db, "seat_reservations", "player_id", account.guest.playerId), 1);
  }
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
});

test("T21 二つの接続の同時申請は本人ごとに一度だけ受け付ける", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "pending-deletion-"));
  using db = setup(join(dir.path, "accounts.sqlite"));
  using second = new DatabaseSync(join(dir.path, "accounts.sqlite"));
  const left = sqlite(db);
  const right = sqlite(second);
  const alice = await guest(left);
  const bob = await guest(left, "西");
  const room = await createRoom(left, alice.guest, now);
  assert.ok(room);
  assert.ok(await confirmSeat(left, room.reservation));
  const joined = await reserveSeat(
    left,
    bob.guest,
    room.reservation.roomId,
    { token: room.token },
    now,
  );
  assert.ok(joined);
  assert.ok(await confirmSeat(left, joined));
  const outcomes = await Promise.all([
    deletion.requestDeletion(left, alice.guest, null, room.reservation.reservationId, now),
    deletion.requestDeletion(right, alice.guest, null, room.reservation.reservationId, now),
    deletion.requestDeletion(left, bob.guest, null, joined.reservationId, now),
    deletion.requestDeletion(right, bob.guest, null, joined.reservationId, now),
  ]);
  assert.equal(outcomes.slice(0, 2).filter(Boolean).length, 1);
  assert.equal(outcomes.slice(2).filter(Boolean).length, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM pending_deletions").get()?.n, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM sessions").get()?.n, 0);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
});

test("T13 退会申請はゲストの本人・世代・期限・確定予約を照合し先行解放なら残す", async () => {
  using db = setup();
  const store = sqlite(db);
  const alice = await guest(store);
  const bob = await guest(store, "西");
  const room = await createRoom(store, alice.guest, now);
  assert.ok(room);
  const id = room.reservation.reservationId;
  assert.equal(await deletion.requestDeletion(store, alice.guest, null, id, now), false);
  assert.ok(await confirmSeat(store, room.reservation));
  assert.equal(await deletion.requestDeletion(store, bob.guest, null, id, now), false);
  assert.equal(
    await deletion.requestDeletion(
      store,
      { ...alice.guest, sessionId: bob.guest.sessionId },
      null,
      id,
      now,
    ),
    false,
  );
  assert.equal(
    await deletion.requestDeletion(store, { ...alice.guest, generation: 2 }, null, id, now),
    false,
  );
  assert.equal(
    await deletion.requestDeletion(store, alice.guest, null, id, alice.guest.expiresAt),
    false,
  );
  assert.equal(
    await deletion.requestDeletion(store, alice.guest, null, "old-reservation", now),
    false,
  );
  assert.equal(await deletion.requestDeletion(store, alice.guest, null, "", now), false);
  assert.ok(await releaseSeat(store, room.reservation));
  assert.equal(await deletion.requestDeletion(store, alice.guest, null, id, now), false);
  assert.deepEqual(await authenticateGuest(store, alice.cookie.split(";")[0], now), alice.guest);
  assert.equal(count(db, "player_stats", "player_id", alice.guest.playerId), 1);
  assert.equal(count(db, "pending_deletions", "player_id", alice.guest.playerId), 0);
});

test("T21 申請の応答消失後も本人は復帰できず重複申請しない", async () => {
  using db = setup();
  const store = sqlite(db);
  const alice = await guest(store);
  const room = await createRoom(store, alice.guest, now);
  assert.ok(room);
  assert.ok(await confirmSeat(store, room.reservation));
  const lostResponse = {
    prepare(sql: string) {
      const statement = store.prepare(sql);
      return {
        bind(...values: SQLInputValue[]) {
          const query = statement.bind(...values);
          return {
            async first<T>() {
              const row = await query.first<T>();
              if (sql.includes("INSERT INTO pending_deletions")) throw new Error("response lost");
              return row;
            },
          };
        },
      };
    },
  };
  await assert.rejects(
    deletion.requestDeletion(lostResponse, alice.guest, null, room.reservation.reservationId, now),
    /response lost/,
  );
  assert.equal(
    await deletion.requestDeletion(store, alice.guest, null, room.reservation.reservationId, now),
    false,
  );
  assert.equal(await authenticateGuest(store, alice.cookie.split(";")[0], now), null);
  assert.equal(count(db, "pending_deletions", "player_id", alice.guest.playerId), 1);
  assert.equal(count(db, "player_stats", "player_id", alice.guest.playerId), 1);
  await assert.rejects(releaseSeat(store, room.reservation), /matching finished notice/);
});

test("T20・T21 結果反映が先行し通知に失敗した後でも申請と再送で相手に重複加算しない", async () => {
  using db = setup();
  const store = sqlite(db);
  const alice = await guest(store);
  const bob = await guest(store, "西");
  const room = await createRoom(store, alice.guest, now);
  assert.ok(room);
  assert.ok(await confirmSeat(store, room.reservation));
  const joined = await reserveSeat(
    store,
    bob.guest,
    room.reservation.roomId,
    { token: room.token },
    now,
  );
  assert.ok(joined);
  assert.ok(await confirmSeat(store, joined));
  const members = {
    A: { playerId: alice.guest.playerId, reservationId: room.reservation.reservationId },
    B: { playerId: bob.guest.playerId, reservationId: joined.reservationId },
  };
  const result: FinishedResult = {
    kind: "settled",
    loser: "A",
    at: now,
    points: { A: 80_000, B: 120_000 },
    wins: { A: 0, B: 1 },
    chombos: { A: 0, B: 0 },
    durationMs: 30_000,
  };
  const finish = () =>
    finishMatch(store, room.reservation.roomId, "already-recorded", members, result, "east");
  db.exec(
    "CREATE TRIGGER fail_notice BEFORE INSERT ON finished_notices BEGIN SELECT RAISE(ABORT, 'notice failure'); END",
  );
  await assert.rejects(finish(), /notice failure/);
  assert.equal(db.prepare("SELECT count(*) n FROM result_receipts").get()?.n, 1);
  assert.equal((await playerStatistics(store, bob.guest, now))?.overall.wins, 1);
  assert.equal(
    await deletion.requestDeletion(store, alice.guest, null, room.reservation.reservationId, now),
    true,
  );
  db.exec("DROP TRIGGER fail_notice");
  await finish();
  await finish();
  assert.equal(count(db, "players", "player_id", alice.guest.playerId), 0);
  assert.equal((await playerStatistics(store, bob.guest, now))?.overall.wins, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM result_receipts").get()?.n, 1);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
});

test("T21 0017移行前は着席中の申請を受け付けず、本人・席・認証を残す", async () => {
  using db = setup(":memory:", false);
  const store = sqlite(db);
  const account = await guest(store);
  db.exec(readFileSync(new URL("./deletion.sql", import.meta.url), "utf8"));
  const room = await createRoom(store, account.guest, now);
  assert.ok(room);
  assert.ok(await confirmSeat(store, room.reservation));
  await assert.rejects(
    deletion.requestDeletion(store, account.guest, null, room.reservation.reservationId, now),
    /no such table/,
  );
  assert.deepEqual(
    await authenticateGuest(store, account.cookie.split(";")[0], now),
    account.guest,
  );
  assert.equal(count(db, "players", "player_id", account.guest.playerId), 1);
  assert.equal(count(db, "player_stats", "player_id", account.guest.playerId), 1);
  assert.equal(count(db, "seat_reservations", "player_id", account.guest.playerId), 1);
});

test("T13 0017移行は既存の未着席チャレンジ・本人・戦績を維持する", async () => {
  using db = setup(":memory:", false);
  const store = sqlite(db);
  const account = await enrolled(store);
  db.exec(readFileSync(new URL("./deletion.sql", import.meta.url), "utf8"));
  db.prepare(`INSERT INTO deletion_challenges (binding, player_id, generation, challenge, issued_at, expires_at)
    VALUES (?, ?, ?, 'legacy', ?, ?)`).run(
    account.guest.sessionId,
    account.guest.playerId,
    account.guest.generation,
    now,
    now + 120_000,
  );
  db.prepare("UPDATE player_stats SET wins = 3 WHERE player_id = ?").run(account.guest.playerId);
  db.exec(readFileSync(new URL("./pending-deletion.sql", import.meta.url), "utf8"));
  assert.equal(await consumeDeletionChallenge(store, account.guest, "legacy", now), true);
  assert.deepEqual(await findPasskey(store, account.key.id), account.key);
  assert.equal((await playerStatistics(store, account.guest, now))?.overall.wins, 3);
  assert.equal(await deleteAccount(store, account.guest, proof(account.key, "legacy"), now), true);
});

test("T21 未消費のチャレンジも着席・失効・鍵消失後には消費できない", async () => {
  for (const revoke of [
    "unconfirmed-seat",
    "confirmed-seat",
    "generation",
    "session-expired",
    "key",
  ] as const) {
    using db = setup();
    const store = sqlite(db);
    const account = await enrolled(store);
    assert.equal(await issueDeletionChallenge(store, account.guest, "deletion", now), true);
    if (revoke === "unconfirmed-seat" || revoke === "confirmed-seat") {
      const room = await createRoom(store, account.guest, now);
      assert.ok(room);
      if (revoke === "confirmed-seat") assert.ok(await confirmSeat(store, room.reservation));
      assert.equal(
        await issueDeletionChallenge(store, account.guest, "another", now + 3_000),
        false,
      );
    }
    if (revoke === "generation")
      db.prepare(
        "UPDATE players SET session_generation = session_generation + 1 WHERE player_id = ?",
      ).run(account.guest.playerId);
    if (revoke === "session-expired")
      db.prepare("UPDATE sessions SET expires_at = ? WHERE session_id = ?").run(
        now,
        account.guest.sessionId,
      );
    if (revoke === "key")
      db.prepare("DELETE FROM passkeys WHERE credential_id = ?").run(account.key.id);
    assert.equal(
      await consumeDeletionChallenge(store, account.guest, "deletion", now),
      false,
      revoke,
    );
    assert.equal(count(db, "deletion_challenges", "player_id", account.guest.playerId), 1);
  }
});

test("T21 登録済みの削除は消費済み退会値と本人鍵・カウンタを照合する", async () => {
  using db = setup();
  const store = sqlite(db);
  const account = await enrolled(store, "first", 7);
  const other = await enrolled(store, "other");
  const valid = proof(account.key);
  assert.equal(await deleteAccount(store, account.guest, null, now), false);
  assert.equal(await deleteAccount(store, account.guest, valid, now), false);
  assert.equal(await issueDeletionChallenge(store, account.guest, "deletion", now), true);
  assert.equal(await deleteAccount(store, account.guest, valid, now), false);
  assert.equal(await consumeDeletionChallenge(store, account.guest, "deletion", now), true);
  for (const key of [
    { ...account.key, id: other.key.id },
    { ...account.key, playerId: other.guest.playerId },
    { ...account.key, generation: account.key.generation + 1 },
    { ...account.key, publicKey: new Uint8Array([1, 2, 3]) },
    { ...account.key, userHandle: other.key.userHandle },
    { ...account.key, counter: 6 },
  ]) {
    assert.equal(await deleteAccount(store, account.guest, proof(key, "deletion", 9), now), false);
  }
  for (const newCounter of [-1, 0, 7, 1.5, NaN, 4_294_967_296]) {
    assert.equal(
      await deleteAccount(store, account.guest, proof(account.key, "deletion", newCounter), now),
      false,
    );
  }
  assert.equal(
    await deleteAccount(store, account.guest, { ...valid, challenge: "other" }, now),
    false,
  );
  assert.equal(await deleteAccount(store, other.guest, valid, now), false);
  db.prepare(
    "INSERT INTO passkeys (credential_id, player_id, public_key, counter) VALUES (?, ?, ?, ?)",
  ).run("backup", account.guest.playerId, new Uint8Array([9]), 0);
  db.prepare(`INSERT INTO sessions (session_id, player_id, generation, expires_at, token_hash)
    SELECT 'other-session', player_id, generation, expires_at, randomblob(32)
    FROM sessions WHERE session_id = ?`).run(account.guest.sessionId);
  const otherSession = { ...account.guest, sessionId: "other-session" };
  assert.equal(await issueDeletionChallenge(store, otherSession, "other-tab", now), true);
  assert.equal(await deleteAccount(store, account.guest, valid, now), true);
  assert.equal(count(db, "sessions", "player_id", account.guest.playerId), 0);
  assert.equal(count(db, "deletion_challenges", "player_id", account.guest.playerId), 0);
  assert.equal(await findPasskey(store, account.key.id), null);
  assert.equal(await findPasskey(store, "backup"), null);
  assert.deepEqual(await authenticateGuest(store, other.cookie.split(";")[0], now), other.guest);
  assert.equal(await authenticateGuest(store, account.cookie.split(";")[0], now), null);
  assert.equal(await deleteAccount(store, account.guest, valid, now), false);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
});

test("T21 常時0の認証器を許容し、既存が0でないカウンタの逆行は拒否する", async () => {
  using db = setup();
  const store = sqlite(db);
  const account = await enrolled(store);
  await consumed(store, account.guest);
  assert.equal(
    await deleteAccount(store, account.guest, proof(account.key, "deletion", 0), now),
    true,
  );
  const next = await enrolled(store, "next", 1);
  await consumed(store, next.guest);
  assert.equal(await deleteAccount(store, next.guest, proof(next.key, "deletion", 0), now), false);
  assert.equal(await deleteAccount(store, next.guest, proof(next.key, "deletion", 2), now), true);
});

test("T21 消費後もセッション・席・鍵・チャレンジを削除時に再照合する", async () => {
  for (const revoke of [
    "generation",
    "session",
    "session-expired",
    "unconfirmed-seat",
    "confirmed-seat",
    "key",
    "user",
    "counter",
    "challenge-reissued",
    "challenge-expired",
  ] as const) {
    using db = setup();
    const store = sqlite(db);
    const account = await enrolled(store, "first", 7);
    await consumed(store, account.guest);
    let time = now;
    if (revoke === "generation")
      db.prepare(
        "UPDATE players SET session_generation = session_generation + 1 WHERE player_id = ?",
      ).run(account.guest.playerId);
    if (revoke === "session")
      db.prepare("DELETE FROM sessions WHERE session_id = ?").run(account.guest.sessionId);
    if (revoke === "session-expired")
      db.prepare("UPDATE sessions SET expires_at = ? WHERE session_id = ?").run(
        now,
        account.guest.sessionId,
      );
    if (revoke === "unconfirmed-seat" || revoke === "confirmed-seat") {
      const room = await createRoom(store, account.guest, now);
      assert.ok(room);
      if (revoke === "confirmed-seat") assert.ok(await confirmSeat(store, room.reservation));
      assert.equal(
        await issueDeletionChallenge(store, account.guest, "seated", now + 3_000),
        false,
      );
      assert.equal(await consumeDeletionChallenge(store, account.guest, "deletion", now), false);
    }
    if (revoke === "key")
      db.prepare("DELETE FROM passkeys WHERE credential_id = ?").run(account.key.id);
    if (revoke === "user")
      db.prepare("DELETE FROM passkey_users WHERE player_id = ?").run(account.guest.playerId);
    if (revoke === "counter")
      db.prepare("UPDATE passkeys SET counter = 8 WHERE credential_id = ?").run(account.key.id);
    if (revoke === "challenge-reissued") {
      time += 3_000;
      assert.equal(await issueDeletionChallenge(store, account.guest, "replacement", time), true);
    }
    if (revoke === "challenge-expired") time += 120_000;
    assert.equal(
      await deleteAccount(store, account.guest, proof(account.key), time),
      false,
      revoke,
    );
    assert.equal(count(db, "players", "player_id", account.guest.playerId), 1, revoke);
  }
});

test("T21 期限直前の証明は有効で、別接続の同時削除は一件だけ成功する", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "deletion-concurrent-"));
  const path = join(dir.path, "accounts.sqlite");
  using db = setup(path);
  using secondDb = new DatabaseSync(path);
  const left = sqlite(db);
  const right = sqlite(secondDb);
  const account = await enrolled(left);
  await consumed(left, account.guest);
  const outcomes = await Promise.all([
    deleteAccount(left, account.guest, proof(account.key), now + 119_999),
    deleteAccount(right, account.guest, proof(account.key), now + 119_999),
  ]);
  assert.equal(outcomes.filter(Boolean).length, 1);
  assert.equal(await authenticateGuest(left, account.cookie.split(";")[0], now), null);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
});

test("T13・T21 未登録の削除も古い本人・期限・未確定を含む席・同時登録を拒否する", async () => {
  using db = setup();
  const left = sqlite(db);
  const account = await guest(left);
  const other = await guest(left, "西");
  assert.equal(
    await deleteAccount(left, { ...account.guest, playerId: other.guest.playerId }, null, now),
    false,
  );
  assert.equal(await deleteAccount(left, { ...account.guest, generation: 2 }, null, now), false);
  assert.equal(await deleteAccount(left, account.guest, null, account.guest.expiresAt), false);
  const room = await createRoom(left, account.guest, now);
  assert.ok(room);
  assert.equal(await deleteAccount(left, account.guest, null, now), false);
  assert.ok(await confirmSeat(left, room.reservation));
  assert.equal(await deleteAccount(left, account.guest, null, now), false);
  db.prepare("DELETE FROM seat_reservations WHERE player_id = ?").run(account.guest.playerId);
  db.prepare("INSERT INTO passkey_users (player_id, user_handle) VALUES (?, ?)").run(
    account.guest.playerId,
    "registered-handle",
  );
  assert.equal(await deleteAccount(left, account.guest, null, now), false);
  db.prepare("DELETE FROM passkey_users WHERE player_id = ?").run(account.guest.playerId);
  assert.equal(await deleteAccount(left, account.guest, null, now), true);
  assert.deepEqual(await authenticateGuest(left, other.cookie.split(";")[0], now), other.guest);
});

test("T21 別接続の登録と削除の順序で旧要求を拒否する", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "deletion-race-"));
  const path = join(dir.path, "accounts.sqlite");
  using db = setup(path);
  using secondDb = new DatabaseSync(path);
  const left = sqlite(db);
  const right = sqlite(secondDb);
  const key = {
    id: "first",
    publicKey: new Uint8Array([1]),
    counter: 0,
    userHandle: "handle-first",
  };
  const first = await guest(left);
  const registered = await registerPasskey(right, first.guest, key, now);
  assert.ok(registered);
  assert.equal(await deleteAccount(left, first.guest, null, now), false);
  assert.equal(await deleteAccount(left, registered.guest, null, now), false);
  assert.deepEqual(await findPasskey(right, key.id), {
    ...key,
    playerId: first.guest.playerId,
    generation: registered.guest.generation,
  });
  const second = await guest(left);
  assert.equal(await deleteAccount(left, second.guest, null, now), true);
  assert.equal(
    await registerPasskey(
      right,
      second.guest,
      { ...key, id: "second", userHandle: "handle-second" },
      now,
    ),
    null,
  );
  const third = await guest(left);
  assert.ok(await createRoom(right, third.guest, now));
  assert.equal(await deleteAccount(left, third.guest, null, now), false);
  const fourth = await guest(left);
  assert.equal(await deleteAccount(left, fourth.guest, null, now), true);
  assert.equal(await createRoom(right, fourth.guest, now), null);
});

async function prepareEastMatch(store: Store, alice: Guest, bob: Guest) {
  const room = await createRoom(store, alice, now);
  assert.ok(room);
  assert.ok(await confirmSeat(store, room.reservation));
  const joined = await reserveSeat(store, bob, room.reservation.roomId, { token: room.token }, now);
  assert.ok(joined);
  assert.ok(await confirmSeat(store, joined));
  const members = {
    A: { playerId: alice.playerId, reservationId: room.reservation.reservationId },
    B: { playerId: bob.playerId, reservationId: joined.reservationId },
  };
  const result: FinishedResult = {
    kind: "settled",
    loser: "B",
    at: now,
    points: { A: 120_000, B: 80_000 },
    wins: { A: 2, B: 1 },
    chombos: { A: 0, B: 0 },
    durationMs: 30_000,
  };
  return { room, members, result };
}

async function finishEastMatch(store: Store, alice: Guest, bob: Guest) {
  const { room, members, result } = await prepareEastMatch(store, alice, bob);
  await finishMatch(store, room.reservation.roomId, "match", members, result, "east");
  return { room, members, result };
}

test("T21 終局後の退会は本人だけを消し、結果の遅延再送でも復活させない", async () => {
  using db = setup();
  const store = sqlite(db);
  const alice = await enrolled(store);
  const bob = await guest(store, "西");
  const { room, members, result } = await finishEastMatch(store, alice.guest, bob.guest);
  const bobStats = await playerStatistics(store, bob.guest, now);
  const bobNotice = await finishedNotice(store, bob.guest.playerId, null, now);
  assert.ok(bobStats && bobNotice);
  assert.equal(count(db, "rematch_offers", "room_id", room.reservation.roomId), 1);
  assert.ok(await finishedNotice(store, alice.guest.playerId, null, now));
  db.prepare("INSERT INTO admission_windows VALUES (?, 'create', 0, 1), (?, 'create', 0, 1)").run(
    alice.guest.playerId,
    bob.guest.playerId,
  );
  assert.equal(await issueChallenge(store, alice.guest, { challenge: "login" }, now), true);
  assert.equal(await issueKeyChallenge(store, alice.guest, { type: "add" }, "manage", now), true);
  await consumed(store, alice.guest);
  assert.equal(await deleteAccount(store, alice.guest, proof(alice.key), now), true);
  for (const table of [
    "players",
    "sessions",
    "player_stats",
    "mode_stats",
    "passkey_users",
    "passkeys",
    "passkey_slots",
    "passkey_slot_sequence",
    "passkey_challenges",
    "key_change_challenges",
    "deletion_challenges",
    "finished_notices",
    "invalid_notices",
    "admission_windows",
  ]) {
    assert.equal(count(db, table, "player_id", alice.guest.playerId), 0, table);
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM result_receipts").get()?.n, 1);
  await finishMatch(store, room.reservation.roomId, "match", members, result, "east");
  assert.equal(await playerStatistics(store, alice.guest, now), null);
  assert.equal(await finishedNotice(store, alice.guest.playerId, null, now), null);
  assert.deepEqual(await playerStatistics(store, bob.guest, now), bobStats);
  assert.deepEqual(await finishedNotice(store, bob.guest.playerId, null, now), bobNotice);
  assert.equal(count(db, "rematch_offers", "room_id", room.reservation.roomId), 0);
  assert.equal(count(db, "player_stats", "player_id", alice.guest.playerId), 0);
  assert.equal(count(db, "mode_stats", "player_id", alice.guest.playerId), 0);
  await assert.rejects(
    recordResult(store, {
      kind: "valid",
      matchId: "unknown-match",
      players: { A: alice.guest.playerId, B: bob.guest.playerId },
      winner: "B",
      score: { mode: "east", netA: -20_000, bankrupt: null },
    }),
    /expected two players/,
  );
  assert.equal(count(db, "result_receipts", "match_id", "unknown-match"), 0);
  assert.deepEqual(await playerStatistics(store, bob.guest, now), bobStats);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
});

function restoreSource() {
  const db = setup();
  db.exec(readFileSync(new URL("./retention.sql", import.meta.url), "utf8"));
  return db;
}

const dayMs = 86_400_000;

function guestRetentionSource(clock: { now: number }) {
  const db = restoreSource();
  db.function("unixepoch", () => Math.floor(clock.now / 1_000));
  db.exec(readFileSync(new URL("./guest-retention.sql", import.meta.url), "utf8"));
  return db;
}

test("T21 保持期間：登録者の認証は利用日を書き込まず、席交代の切替元は準備行の回収まで残す", async () => {
  const clock = { now };
  using db = guestRetentionSource(clock);
  const store = sqlite(db);
  const source = await guest(store);
  const { account } = await retentionLogin(store, source.guest, 1);
  const readOnly = {
    prepare(sql: string) {
      assert.match(sql, /^SELECT /);
      return store.prepare(sql);
    },
  };
  for (const time of [now, now + dayMs]) {
    assert.deepEqual(
      await authenticateGuest(readOnly, account.cookie.split(";")[0], time),
      account.guest,
    );
  }
  clock.now += 31 * dayMs;
  await retention.purgeInactiveGuests(store, clock.now);
  assert.equal(count(db, "players", "player_id", source.guest.playerId), 1);
  assert.equal(count(db, "seat_logins", "source_player_id", source.guest.playerId), 1);
  await purgeExpired(store, clock.now);
  await retention.purgeInactiveGuests(store, clock.now);
  assert.equal(count(db, "players", "player_id", source.guest.playerId), 0);
  assert.equal(count(db, "players", "player_id", account.guest.playerId), 1);
});

test("T13 保持期間：最終利用から30日を前倒しせず、既存の清掃ではゲストを消さない", async () => {
  const clock = { now };
  using db = guestRetentionSource(clock);
  const store = sqlite(db);
  const account = await guest(store);
  const issuedDay = Math.floor(clock.now / dayMs);
  const lastDayRow = db.prepare(
    "SELECT guest_last_day AS day, typeof(guest_last_day) AS type FROM players WHERE player_id = ?",
  );
  const issued = lastDayRow.get(account.guest.playerId);
  assert.equal(issued?.day, issuedDay);
  assert.equal(issued?.type, "integer");

  clock.now = (issuedDay + 2) * dayMs - 1;
  assert.deepEqual(
    await authenticateGuest(store, account.cookie.split(";")[0], clock.now),
    account.guest,
  );
  const lastDay = Math.floor(clock.now / dayMs);
  assert.equal(lastDayRow.get(account.guest.playerId)?.day, lastDay);
  clock.now = (issuedDay + 31) * dayMs;
  await retention.purgeInactiveGuests(store, clock.now);
  assert.equal(count(db, "players", "player_id", account.guest.playerId), 1);
  clock.now = (lastDay + 31) * dayMs - 1;
  await retention.purgeInactiveGuests(store, clock.now);
  assert.equal(count(db, "players", "player_id", account.guest.playerId), 1);
  clock.now++;
  await purgeExpired(store, clock.now);
  assert.equal(count(db, "players", "player_id", account.guest.playerId), 1);
  await retention.purgeInactiveGuests(store, clock.now);
  for (const table of ["players", "sessions", "player_stats"])
    assert.equal(count(db, table, "player_id", account.guest.playerId), 0, table);
  await retention.purgeInactiveGuests(store, clock.now);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
});

test("T13 保持期間：保護対象を除き、古い未登録ゲストから一度に32人ずつ回収する", async () => {
  const clock = { now };
  using db = restoreSource();
  db.function("unixepoch", () => Math.floor(clock.now / 1_000));
  const store = sqlite(db);
  const legacy = await guest(store);
  db.exec(readFileSync(new URL("./guest-retention.sql", import.meta.url), "utf8"));
  assert.equal(
    db
      .prepare("SELECT guest_last_day AS day FROM players WHERE player_id = ?")
      .get(legacy.guest.playerId)?.day,
    null,
  );

  const registered = await enrolled(store, "retention-registered");
  const waiting = await guest(store);
  const waitingRoom = await createRoom(store, waiting.guest, now);
  assert.ok(waitingRoom);
  const playing = await guest(store);
  const room = await createRoom(store, playing.guest, now);
  assert.ok(room);
  assert.ok(await confirmSeat(store, room.reservation));
  const pending = await guest(store);
  db.prepare("INSERT INTO pending_deletions (player_id, reservation_id) VALUES (?, ?)").run(
    pending.guest.playerId,
    "pending-without-seat",
  );
  clock.now += 31 * dayMs;
  const recent = await guest(store);
  const live = await createGuest(store, "有効", clock.now);
  assert.ok(live);
  const day = Math.floor(clock.now / dayMs);
  const setDay = db.prepare("UPDATE players SET guest_last_day = ? WHERE player_id = ?");
  const protectedAccounts = [registered, waiting, playing, pending, live];
  for (const account of protectedAccounts) setDay.run(day - 100, account.guest.playerId);

  const eligible = [];
  for (let i = 0; i < 33; i++) {
    const account = await guest(store);
    setDay.run(day - 31 - i, account.guest.playerId);
    eligible.push(account);
  }
  await retention.purgeInactiveGuests(store, clock.now);
  for (const [i, account] of eligible.entries())
    assert.equal(
      count(db, "players", "player_id", account.guest.playerId),
      i === 0 ? 1 : 0,
      `${i}`,
    );
  for (const account of [...protectedAccounts, legacy, recent])
    assert.equal(count(db, "players", "player_id", account.guest.playerId), 1);
  assert.equal(count(db, "pending_deletions", "player_id", pending.guest.playerId), 1);
  assert.equal(count(db, "seat_reservations", "player_id", waiting.guest.playerId), 1);
  assert.equal(count(db, "seat_reservations", "player_id", playing.guest.playerId), 1);

  await retention.purgeInactiveGuests(store, clock.now);
  assert.equal(count(db, "players", "player_id", eligible[0].guest.playerId), 0);
  for (const account of [...protectedAccounts, legacy, recent])
    assert.equal(count(db, "players", "player_id", account.guest.playerId), 1);
  assert.equal(await releaseSeat(store, waitingRoom.reservation), true);
  assert.equal(
    db
      .prepare("SELECT guest_last_day AS day FROM players WHERE player_id = ?")
      .get(waiting.guest.playerId)?.day,
    day,
  );
  await retention.purgeInactiveGuests(store, clock.now);
  assert.equal(count(db, "players", "player_id", waiting.guest.playerId), 1);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
});

test("T20 保持期間：戦績反映待ちの席を守り、席解放日から再び30日待つ", async () => {
  const clock = { now };
  using db = guestRetentionSource(clock);
  const store = sqlite(db);
  const alice = await guest(store);
  const bob = await guest(store, "西");
  const { room, members, result } = await prepareEastMatch(store, alice.guest, bob.guest);
  const finish = () =>
    finishMatch(store, room.reservation.roomId, "match", members, result, "east");
  clock.now = (Math.floor(now / dayMs) + 31) * dayMs;
  db.exec(
    "CREATE TRIGGER fail_retention_result BEFORE INSERT ON result_receipts BEGIN SELECT RAISE(ABORT, 'result failure'); END",
  );
  await assert.rejects(finish(), /result failure/);
  await retention.purgeInactiveGuests(store, clock.now);
  for (const account of [alice, bob]) {
    assert.equal(count(db, "players", "player_id", account.guest.playerId), 1);
    assert.equal(count(db, "seat_reservations", "player_id", account.guest.playerId), 1);
  }

  db.exec("DROP TRIGGER fail_retention_result");
  await finish();
  const releaseDay = Math.floor(clock.now / dayMs);
  for (const account of [alice, bob]) {
    assert.equal(count(db, "seat_reservations", "player_id", account.guest.playerId), 0);
    assert.equal(
      db
        .prepare("SELECT guest_last_day AS day FROM players WHERE player_id = ?")
        .get(account.guest.playerId)?.day,
      releaseDay,
    );
  }
  clock.now = (releaseDay + 31) * dayMs - 1;
  await retention.purgeInactiveGuests(store, clock.now);
  for (const account of [alice, bob])
    assert.equal(count(db, "players", "player_id", account.guest.playerId), 1);
  clock.now++;
  await retention.purgeInactiveGuests(store, clock.now);
  for (const account of [alice, bob])
    assert.equal(count(db, "players", "player_id", account.guest.playerId), 0);
  assert.equal(count(db, "result_receipts", "match_id", "match"), 1);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
});

test("T20・T21 保持期間：清掃失敗から再試行し、結果再送でも相手の戦績を重複させない", async () => {
  const clock = { now };
  using db = guestRetentionSource(clock);
  const store = sqlite(db);
  const alice = await guest(store);
  const bob = await enrolled(store);
  const { room, members, result } = await finishEastMatch(store, alice.guest, bob.guest);
  const stats = await playerStatistics(store, bob.guest, now);
  assert.equal(stats?.overall.losses, 1);
  db.prepare("INSERT INTO admission_windows VALUES (?, 'create', 0, 1)").run(alice.guest.playerId);
  const tables = [
    "players",
    "sessions",
    "player_stats",
    "mode_stats",
    "finished_notices",
    "admission_windows",
  ];
  for (const table of tables)
    assert.equal(count(db, table, "player_id", alice.guest.playerId), 1, table);

  clock.now = (Math.floor(now / dayMs) + 31) * dayMs;
  db.exec(
    "CREATE TRIGGER fail_retention_delete BEFORE DELETE ON players BEGIN SELECT RAISE(ABORT, 'retention failure'); END",
  );
  await assert.rejects(retention.purgeInactiveGuests(store, clock.now), /retention failure/);
  for (const table of tables)
    assert.equal(count(db, table, "player_id", alice.guest.playerId), 1, table);
  assert.equal(count(db, "result_receipts", "match_id", "match"), 1);
  db.exec("DROP TRIGGER fail_retention_delete");
  await retention.purgeInactiveGuests(store, clock.now);
  for (const table of tables)
    assert.equal(count(db, table, "player_id", alice.guest.playerId), 0, table);
  assert.equal(count(db, "result_receipts", "match_id", "match"), 1);
  const login = await loginWithPasskey(store, null, bob.key, 1, clock.now);
  assert.ok(login);
  assert.deepEqual(await playerStatistics(store, login.guest, clock.now), stats);

  await finishMatch(store, room.reservation.roomId, "match", members, result, "east");
  await retention.purgeInactiveGuests(store, clock.now);
  for (const table of tables)
    assert.equal(count(db, table, "player_id", alice.guest.playerId), 0, table);
  assert.equal(count(db, "result_receipts", "match_id", "match"), 1);
  assert.deepEqual(await playerStatistics(store, login.guest, clock.now), stats);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
});

test("T13/T20/T21 保持期間：セッション失効・通知回収・退会と90日後の再送を区別する", async () => {
  for (const deleted of [false, true]) {
    using db = restoreSource();
    const store = sqlite(db);
    const alice = await guest(store);
    const bob = await enrolled(store);
    const { room, members, result } = await finishEastMatch(store, alice.guest, bob.guest);
    const stats = await playerStatistics(store, bob.guest, now);
    assert.equal(stats?.overall.losses, 1);
    if (deleted) assert.ok(await deleteAccount(store, alice.guest, null, now));
    else {
      const cookie = alice.cookie.split(";")[0];
      const expiry = now + 30 * dayMs;
      assert.ok(await authenticateGuest(store, cookie, expiry - 1));
      assert.equal(await authenticateGuest(store, cookie, expiry), null);
    }
    const later = now + 90 * dayMs;
    await purgeExpired(store, later);
    assert.equal(db.prepare("SELECT count(*) AS n FROM finished_notices").get()?.n, 0);
    assert.equal(count(db, "result_receipts", "match_id", "match"), 1);
    await finishMatch(store, room.reservation.roomId, "match", members, result, "east");
    assert.equal(count(db, "result_receipts", "match_id", "match"), 1);
    assert.equal(count(db, "players", "player_id", alice.guest.playerId), deleted ? 0 : 1);
    const wins = db.prepare("SELECT wins FROM player_stats WHERE player_id = ?");
    assert.equal(wins.get(alice.guest.playerId)?.wins, deleted ? undefined : 1);
    assert.equal(count(db, "mode_stats", "player_id", alice.guest.playerId), deleted ? 0 : 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM finished_notices").get()?.n, 0);
    assert.equal(await playerStatistics(store, bob.guest, later), null);
    const login = await loginWithPasskey(store, null, bob.key, 1, later);
    assert.ok(login);
    assert.deepEqual(await playerStatistics(store, login.guest, later), stats);
  }
});

test("T13 保持期間：別IDへの切替後は元のセッション期限から最終利用を判定できない", async () => {
  using db = restoreSource();
  const store = sqlite(db);
  const source = await guest(store);
  const target = await enrolled(store);
  assert.ok(await loginWithPasskey(store, source.guest, target.key, 1, now + dayMs));
  assert.equal(count(db, "sessions", "player_id", source.guest.playerId), 0);
  assert.equal(count(db, "players", "player_id", source.guest.playerId), 1);
  assert.equal(count(db, "player_stats", "player_id", source.guest.playerId), 1);
});

test("保持期間：500人・250戦ずつ30日間の継続利用と全員新規の保存量を比較する", (t) => {
  for (const churn of [false, true]) {
    using db = restoreSource();
    const used = db.prepare(`SELECT (page_count - freelist_count) * page_size AS bytes
      FROM pragma_page_count, pragma_freelist_count, pragma_page_size`);
    const initial = Number(used.get()?.bytes);
    const create = db.prepare(`INSERT INTO new_guests
      VALUES (?, '合成ゲスト', ?, 1, ?, randomblob(32))`);
    const record = db.prepare(`INSERT INTO match_results_scored
      VALUES (?, randomblob(32), ?, ?, ?, 'deathmatch', 48000, NULL)`);
    let players: string[] = [];
    db.exec("BEGIN");
    for (let day = 0; day < 30; day++) {
      if (churn || day === 0) {
        players = Array.from({ length: 500 }, () => {
          const id = crypto.randomUUID();
          create.run(id, crypto.randomUUID(), now + (day + 30) * dayMs);
          return id;
        });
      }
      for (let i = 0; i < players.length; i += 2)
        record.run(crypto.randomUUID(), players[i], players[i + 1], players[i]);
    }
    db.exec("COMMIT");
    const people = churn ? 15000 : 500;
    for (const table of ["players", "sessions", "player_stats", "mode_stats"])
      assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, people, table);
    assert.equal(db.prepare("SELECT count(*) AS n FROM result_receipts").get()?.n, 7500);
    assert.equal(db.prepare("SELECT sum(wins) AS n FROM player_stats").get()?.n, 7500);
    assert.equal(db.prepare("SELECT sum(losses) AS n FROM mode_stats").get()?.n, 7500);
    const bytes = Number(used.get()?.bytes) - initial;
    assert.ok(bytes > 0);
    t.diagnostic(`${people} ID / 7500戦: SQLite使用量の増分 ${bytes} bytes`);
  }
});

// 演習の正本は書き込みを止めたテスト内のDB。候補自身から鮮度は判定できない。
function matchesRestore(current: DatabaseSync, path: string): boolean {
  current.prepare("ATTACH DATABASE ? AS candidate").run(`${pathToFileURL(path).href}?mode=ro`);
  try {
    for (const db of ["main", "candidate"]) {
      if (current.prepare(`PRAGMA ${db}.integrity_check`).get()?.integrity_check !== "ok")
        return false;
      if (current.prepare(`PRAGMA ${db}.foreign_key_check`).get()) return false;
    }
    // 全表に主キーがあるため、双方向の差集合で追加・欠落・内容の変更を検出できる。
    function differs(table: string, columns = "*") {
      const original = `SELECT ${columns} FROM main.${table}`;
      const copy = `SELECT ${columns} FROM candidate.${table}`;
      return (
        current
          .prepare(`SELECT 1 WHERE EXISTS (${original} EXCEPT ${copy})
        OR EXISTS (${copy} EXCEPT ${original})`)
          .get() !== undefined
      );
    }
    if (differs("sqlite_schema", "type, name, tbl_name, sql")) return false;
    for (const table of [
      "seat_reservations",
      "pending_deletions",
      "seat_logins",
      ...retentionChallenges,
    ]) {
      if (current.prepare(`SELECT 1 FROM main.${table} LIMIT 1`).get()) return false;
    }
    const tables = current
      .prepare("SELECT name FROM main.sqlite_schema WHERE type = 'table'")
      .all();
    return tables.every(
      ({ name }) => typeof name === "string" && /^[a-z_]+$/.test(name) && !differs(name),
    );
  } finally {
    current.exec("DETACH DATABASE candidate");
  }
}

test("T21 復元候補で公開βの最終利用日や自動削除が巻き戻るものを拒否する", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "restore-"));
  using current = guestRetentionSource({ now });
  const store = sqlite(current);
  const account = await guest(store);
  const path = join(dir.path, "candidate.sqlite");
  await backup(current, path);
  assert.ok(await authenticateGuest(store, account.cookie.split(";")[0], now + dayMs));
  assert.equal(matchesRestore(current, path), false);
  await backup(current, path);
  assert.equal(matchesRestore(current, path), true);
  await retention.purgeInactiveGuests(store, now + 32 * dayMs);
  assert.equal(count(current, "players", "player_id", account.guest.playerId), 0);
  assert.equal(matchesRestore(current, path), false);
  await backup(current, path);
  assert.equal(matchesRestore(current, path), true);
});

test("T21 復元候補で退会や相手の戦績が巻き戻るものを拒否し、再送でも復活させない", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "restore-"));
  using current = restoreSource();
  const store = sqlite(current);
  const alice = await enrolled(store);
  const bob = await guest(store, "西");
  const beforeMatch = join(dir.path, "before-match.sqlite");
  const beforeDeletion = join(dir.path, "before-deletion.sqlite");
  const candidate = join(dir.path, "candidate.sqlite");
  await backup(current, beforeMatch);
  const { room, members, result } = await finishEastMatch(store, alice.guest, bob.guest);
  await backup(current, beforeDeletion);
  await consumed(store, alice.guest);
  assert.equal(await deleteAccount(store, alice.guest, proof(alice.key), now), true);
  const stats = await playerStatistics(store, bob.guest, now);
  assert.equal(stats?.overall.losses, 1);
  assert.equal(matchesRestore(current, beforeMatch), false);
  assert.equal(matchesRestore(current, beforeDeletion), false);

  await backup(current, candidate);
  assert.equal(matchesRestore(current, candidate), true);
  {
    using copy = new DatabaseSync(candidate);
    const restored = sqlite(copy);
    await finishMatch(restored, room.reservation.roomId, "match", members, result, "east");
    assert.equal(await authenticateGuest(restored, alice.cookie.split(";")[0], now), null);
    assert.equal(await findPasskey(restored, alice.key.id), null);
    assert.equal(count(copy, "players", "player_id", alice.guest.playerId), 0);
    assert.equal(count(copy, "player_stats", "player_id", alice.guest.playerId), 0);
    assert.deepEqual(await playerStatistics(restored, bob.guest, now), stats);
  }
  assert.equal(matchesRestore(current, candidate), true);
  for (const sql of [
    "UPDATE player_stats SET losses = 0",
    "UPDATE mode_stats SET net_points = 0",
    "DELETE FROM result_receipts",
    "UPDATE result_receipts SET fingerprint = zeroblob(32)",
    "DROP TRIGGER delete_player_data",
  ]) {
    await backup(current, candidate);
    using copy = new DatabaseSync(candidate);
    copy.exec(sql);
    assert.equal(matchesRestore(current, candidate), false, sql);
  }
});

test("T21 復元候補で旧セッションの復活や未完の認証・予約・削除を認めない", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "restore-"));
  using current = restoreSource();
  const store = sqlite(current);
  const alice = await enrolled(store);
  const candidate = join(dir.path, "candidate.sqlite");
  await backup(current, candidate);
  const login = await loginWithPasskey(store, null, alice.key, 1, now);
  assert.ok(login);
  assert.equal(matchesRestore(current, candidate), false);
  await backup(current, candidate);
  assert.equal(matchesRestore(current, candidate), true);
  {
    using copy = new DatabaseSync(candidate, { readOnly: true });
    const restored = sqlite(copy);
    assert.equal(await authenticateGuest(restored, alice.cookie.split(";")[0], now), null);
    assert.ok(await authenticateGuest(restored, login.cookie.split(";")[0], now));
  }
  for (const issue of [
    () => issueChallenge(store, login.guest, { challenge: "login" }, now),
    () => issueKeyChallenge(store, login.guest, { type: "add" }, "manage", now),
    () => issueDeletionChallenge(store, login.guest, "deletion", now),
  ]) {
    assert.ok(await issue());
    await backup(current, candidate);
    assert.equal(matchesRestore(current, candidate), false);
    await purgeExpired(store, now + challengeLifetime);
    assert.equal(matchesRestore(current, candidate), false);
    await backup(current, candidate);
    assert.equal(matchesRestore(current, candidate), true);
  }
  const bob = await guest(store);
  const room = await createRoom(store, bob.guest, now);
  assert.ok(room);
  await backup(current, candidate);
  assert.equal(matchesRestore(current, candidate), false);
  assert.ok(await confirmSeat(store, room.reservation));
  assert.ok(
    await deletion.requestDeletion(store, bob.guest, null, room.reservation.reservationId, now),
  );
  await backup(current, candidate);
  assert.equal(matchesRestore(current, candidate), false);

  // 不完全な復旧で、対応する席がない申請だけが残った場合も拒否する。
  using incomplete = restoreSource();
  const orphan = await guest(sqlite(incomplete));
  incomplete
    .prepare("INSERT INTO pending_deletions VALUES (?, ?)")
    .run(orphan.guest.playerId, "orphan");
  await backup(incomplete, candidate);
  assert.equal(matchesRestore(incomplete, candidate), false);
});

test("T21 復元候補が存在しない、壊れている、または照合元を読めない場合は中断する", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "restore-"));
  using current = restoreSource();
  const candidate = join(dir.path, "candidate.sqlite");
  assert.throws(() => matchesRestore(current, candidate));
  writeFileSync(candidate, "invalid");
  assert.throws(() => matchesRestore(current, candidate));
  const valid = join(dir.path, "valid.sqlite");
  await backup(current, valid);
  current.close();
  assert.throws(() => matchesRestore(current, valid));
});

test("T21 チャレンジ消費と削除の応答消失は再送で重複確定しない", async () => {
  using db = setup();
  const store = sqlite(db);
  const account = await enrolled(store);
  function loseResponse(fragment: string) {
    return {
      prepare(sql: string) {
        const statement = store.prepare(sql);
        return {
          bind(...values: SQLInputValue[]) {
            const query = statement.bind(...values);
            return {
              async first<T>() {
                const row = await query.first<T>();
                if (sql.includes(fragment)) throw new Error("response lost");
                return row;
              },
            };
          },
        };
      },
    };
  }
  assert.equal(await issueDeletionChallenge(store, account.guest, "first", now), true);
  await assert.rejects(
    consumeDeletionChallenge(
      loseResponse("UPDATE deletion_challenges"),
      account.guest,
      "first",
      now,
    ),
    /response lost/,
  );
  assert.equal(await consumeDeletionChallenge(store, account.guest, "first", now), false);
  assert.deepEqual(
    await authenticateGuest(store, account.cookie.split(";")[0], now),
    account.guest,
  );
  await consumed(store, account.guest, "retry", now + 3_000);
  await assert.rejects(
    deleteAccount(
      loseResponse("DELETE FROM players"),
      account.guest,
      proof(account.key, "retry"),
      now + 3_000,
    ),
    /response lost/,
  );
  assert.equal(
    await deleteAccount(store, account.guest, proof(account.key, "retry"), now + 3_000),
    false,
  );
  assert.equal(await authenticateGuest(store, account.cookie.split(";")[0], now), null);
  assert.equal(count(db, "player_stats", "player_id", account.guest.playerId), 0);
});

test("T21 他席へのログイン準備の送信元も消し、障害なら全削除を戻す", async () => {
  for (const failTable of ["player_stats", "sessions"] as const) {
    using db = setup();
    const store = sqlite(db);
    const source = await guest(store);
    const target = await enrolled(store);
    const room = await createRoom(store, target.guest, now);
    assert.ok(room);
    assert.ok(await confirmSeat(store, room.reservation));
    const pending = await prepareSeatLogin(
      store,
      source.guest,
      target.key,
      1,
      { ...room.reservation, confirmed: true },
      now,
    );
    assert.ok(pending);
    const unrelatedSource = await guest(store, "別");
    const unrelatedTarget = await enrolled(store, "unrelated");
    const unrelatedRoom = await createRoom(store, unrelatedTarget.guest, now);
    assert.ok(unrelatedRoom);
    assert.ok(await confirmSeat(store, unrelatedRoom.reservation));
    const unrelatedPending = await prepareSeatLogin(
      store,
      unrelatedSource.guest,
      unrelatedTarget.key,
      1,
      { ...unrelatedRoom.reservation, confirmed: true },
      now,
    );
    assert.ok(unrelatedPending);
    db.prepare("INSERT INTO invalid_notices (player_id, room_id, ended_at) VALUES (?, ?, ?)").run(
      source.guest.playerId,
      "old-room",
      now,
    );
    db.exec(
      `CREATE TRIGGER fail_deletion BEFORE DELETE ON ${failTable} BEGIN SELECT RAISE(ABORT, 'injected failure'); END`,
    );
    await assert.rejects(deleteAccount(store, source.guest, null, now), /injected failure/);
    assert.deepEqual(
      await authenticateGuest(store, source.cookie.split(";")[0], now),
      source.guest,
    );
    assert.equal(count(db, "player_stats", "player_id", source.guest.playerId), 1);
    assert.equal(count(db, "seat_logins", "source_player_id", source.guest.playerId), 1);
    assert.equal(count(db, "invalid_notices", "player_id", source.guest.playerId), 1);
    db.exec("DROP TRIGGER fail_deletion");
    assert.equal(await deleteAccount(store, source.guest, null, now), true);
    assert.equal(count(db, "seat_logins", "source_player_id", source.guest.playerId), 0);
    assert.equal(count(db, "invalid_notices", "player_id", source.guest.playerId), 0);
    assert.equal(await commitSeatLogin(store, pending.login, now), null);
    assert.equal(count(db, "seat_logins", "source_player_id", unrelatedSource.guest.playerId), 1);
    assert.ok(await commitSeatLogin(store, unrelatedPending.login, now));
    assert.deepEqual(
      await authenticateGuest(store, target.cookie.split(";")[0], now),
      target.guest,
    );
    assert.equal(count(db, "seat_reservations", "player_id", target.guest.playerId), 1);
    assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
  }
});
