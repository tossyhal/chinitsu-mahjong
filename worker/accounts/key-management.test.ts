import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { URL } from "node:url";
import { consumeChallenge, issueChallenge } from "./challenges.ts";
import { authenticateGuest, createGuest, type Guest } from "./guests.ts";
import {
  addKey,
  consumeAddition,
  consumeKeyChallenge,
  issueKeyChallenge,
  listKeys,
  reauthenticateKey,
  type KeyChange,
} from "./key-management.ts";
import { findPasskey, loginWithPasskey, registerPasskey } from "./passkeys.ts";
import { createRoom } from "./seats.ts";

const now = 1_800_000_000_000;
const adding = { type: "add", challenge: "authentication" } as const;
const key = { id: "first", publicKey: new Uint8Array([1, 2, 3]), counter: 0, userHandle: "handle" };

function setup(path = ":memory:") {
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
    "capacity",
    "next-hand",
  ]) {
    db.exec(readFileSync(new URL(`./${name}.sql`, import.meta.url), "utf8"));
  }
  return db;
}

function migrate(db: DatabaseSync) {
  db.exec(readFileSync(new URL("./key-management.sql", import.meta.url), "utf8"));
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
  };
}

async function enrolled(store: ReturnType<typeof sqlite>) {
  const original = await createGuest(store, "雀", now);
  assert.ok(original);
  const result = await registerPasskey(store, original.guest, key, now);
  assert.ok(result);
  return result;
}

async function prepareChange(
  store: ReturnType<typeof sqlite>,
  guest: Guest,
  change: KeyChange,
  time = now,
) {
  assert.equal(await issueKeyChallenge(store, guest, change, "authentication", time), true);
  assert.equal(await consumeKeyChallenge(store, guest, change, "authentication", time), true);
}

async function reauthenticate(
  store: ReturnType<typeof sqlite>,
  guest: Guest,
  change: KeyChange,
  id = key.id,
  time = now,
) {
  const stored = await findPasskey(store, id);
  assert.ok(stored);
  return reauthenticateKey(
    store,
    guest,
    stored,
    stored.counter + 1,
    { ...change, challenge: "authentication" },
    change.type === "add" ? "registration" : null,
    time,
  );
}

async function add(store: ReturnType<typeof sqlite>, guest: Guest, id: string, time = now) {
  const change = { type: "add" } as const;
  await prepareChange(store, guest, change, time);
  const verified = await reauthenticate(store, guest, change, key.id, time);
  assert.ok(verified);
  assert.equal(await consumeAddition(store, verified.guest, "registration", time), true);
  const added = await addKey(store, verified.guest, { ...key, id }, time);
  assert.ok(added);
  return added;
}

test("T13 移行前の初回鍵を番号1で表示し、旧セッションでは拒否する", async () => {
  using db = setup();
  const store = sqlite(db);
  const original = await createGuest(store, "雀", now);
  assert.ok(original);
  const registered = await registerPasskey(store, original.guest, key, now);
  assert.ok(registered);
  migrate(db);
  assert.deepEqual(await listKeys(store, registered.guest, now), [
    { slot: 1, id: key.id, userHandle: key.userHandle },
  ]);
  assert.equal(await listKeys(store, original.guest, now), null);
  const stored = await findPasskey(store, key.id);
  assert.ok(stored);
  const loggedIn = await loginWithPasskey(store, null, stored, 0, now);
  assert.ok(loggedIn);
  assert.equal(await listKeys(store, registered.guest, now), null);
  assert.deepEqual(
    (await listKeys(store, loggedIn.guest, now))?.map((row) => row.slot),
    [1],
  );
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
});

test("T21 管理チャレンジは用途・対象・本人・世代・期限に束縛し、再発行を制限する", async () => {
  using db = setup();
  migrate(db);
  const store = sqlite(db);
  const account = await enrolled(store);
  const change = { type: "add" } as const;
  assert.equal(
    await issueKeyChallenge(store, account.guest, { type: "remove", slot: 1 }, "x", now),
    false,
  );
  assert.equal(await issueChallenge(store, account.guest, { challenge: "login" }, now), true);
  assert.equal(await issueKeyChallenge(store, account.guest, change, "x", now), true);
  assert.ok(await consumeChallenge(store, account.guest, "login", "login", now));
  assert.equal(await issueKeyChallenge(store, account.guest, change, "y", now + 2_999), false);
  assert.equal(
    await consumeKeyChallenge(store, account.guest, { type: "remove", slot: 1 }, "x", now),
    false,
  );
  assert.equal(await consumeKeyChallenge(store, account.guest, change, "y", now), false);
  assert.equal(
    await consumeKeyChallenge(store, { ...account.guest, generation: 1 }, change, "x", now),
    false,
  );
  assert.equal(
    await consumeKeyChallenge(store, { ...account.guest, playerId: "other" }, change, "x", now),
    false,
  );
  assert.equal(await consumeAddition(store, account.guest, "x", now), false);
  const consumed = await Promise.all([
    consumeKeyChallenge(store, account.guest, change, "x", now),
    consumeKeyChallenge(store, account.guest, change, "x", now),
  ]);
  assert.equal(consumed.filter(Boolean).length, 1);
  assert.equal(await issueKeyChallenge(store, account.guest, change, "y", now + 3_000), true);
  assert.equal(await consumeKeyChallenge(store, account.guest, change, "y", now + 123_000), false);
  assert.equal(await issueKeyChallenge(store, account.guest, change, "z", now + 123_000), true);
  assert.equal(await consumeKeyChallenge(store, account.guest, change, "z", now + 242_999), true);
});

test("T13・T21 追加と削除は別鍵で再認証し、交代後の番号を再利用しない", async () => {
  using db = setup();
  migrate(db);
  const store = sqlite(db);
  const first = await enrolled(store);
  const second = await add(store, first.guest, "second");
  assert.equal(await authenticateGuest(store, first.cookie.split(";")[0], now), null);
  assert.deepEqual(
    (await listKeys(store, second.guest, now))?.map((row) => row.slot),
    [1, 2],
  );
  const remove = { type: "remove", slot: 2 } as const;
  assert.equal(await issueKeyChallenge(store, second.guest, remove, "authentication", now), true);
  assert.equal(
    await consumeKeyChallenge(
      store,
      second.guest,
      { type: "remove", slot: 1 },
      "authentication",
      now,
    ),
    false,
  );
  assert.equal(await consumeKeyChallenge(store, second.guest, remove, "authentication", now), true);
  assert.equal(await reauthenticate(store, second.guest, remove, "second"), null);
  const removed = await reauthenticate(store, second.guest, remove);
  assert.ok(removed);
  assert.equal(await authenticateGuest(store, second.cookie.split(";")[0], now), null);
  assert.deepEqual(
    (await listKeys(store, removed.guest, now))?.map((row) => row.slot),
    [1],
  );
  assert.equal(
    await issueKeyChallenge(store, removed.guest, { type: "remove", slot: 1 }, "x", now),
    false,
  );
  const third = await add(store, removed.guest, "third");
  assert.deepEqual(
    (await listKeys(store, third.guest, now))?.map((row) => row.slot),
    [1, 3],
  );
  assert.equal(
    await consumeKeyChallenge(store, second.guest, remove, "authentication", now),
    false,
  );
});

test("T21 再認証と追加確定は鍵・本人・世代・カウンタ・着席を再照合する", async () => {
  using db = setup();
  migrate(db);
  const store = sqlite(db);
  const account = await enrolled(store);
  const stored = await findPasskey(store, key.id);
  assert.ok(stored);
  const change = adding;
  assert.equal(await issueKeyChallenge(store, account.guest, change, "authentication", now), true);
  assert.equal(
    await reauthenticateKey(store, account.guest, stored, 1, change, "registration", now),
    null,
  );
  assert.equal(
    await consumeKeyChallenge(store, account.guest, change, "authentication", now),
    true,
  );
  for (const stale of [
    { id: "other" },
    { playerId: "other" },
    { generation: 1 },
    { publicKey: new Uint8Array([9]) },
    { userHandle: "other" },
    { counter: 1 },
  ]) {
    assert.equal(
      await reauthenticateKey(
        store,
        account.guest,
        { ...stored, ...stale },
        2,
        change,
        "registration",
        now,
      ),
      null,
    );
  }
  for (const invalid of [-1, 1.5, NaN, 4_294_967_296]) {
    assert.equal(
      await reauthenticateKey(store, account.guest, stored, invalid, change, "registration", now),
      null,
    );
  }
  assert.equal(await reauthenticateKey(store, account.guest, stored, 1, change, null, now), null);
  db.prepare("UPDATE passkeys SET counter = 5 WHERE credential_id = ?").run(key.id);
  assert.equal(
    await reauthenticateKey(store, account.guest, stored, 1, change, "registration", now),
    null,
  );
  db.prepare("UPDATE passkeys SET counter = 0 WHERE credential_id = ?").run(key.id);
  const room = await createRoom(store, account.guest, now);
  assert.ok(room);
  assert.equal(await listKeys(store, account.guest, now), null);
  assert.equal(
    await reauthenticateKey(store, account.guest, stored, 1, change, "registration", now),
    null,
  );
  db.prepare("DELETE FROM seat_reservations WHERE player_id = ?").run(account.guest.playerId);
  const verified = await reauthenticateKey(
    store,
    account.guest,
    stored,
    1,
    change,
    "registration",
    now,
  );
  assert.ok(verified);
  assert.equal(await consumeAddition(store, account.guest, "registration", now), false);
  assert.equal(await addKey(store, verified.guest, { ...key, id: "second" }, now), null);
  assert.equal(await consumeAddition(store, verified.guest, "registration", now), true);
  assert.equal(await consumeAddition(store, verified.guest, "registration", now), false);
  assert.equal(
    await addKey(store, verified.guest, { ...key, id: "second", userHandle: "other" }, now),
    null,
  );
  assert.equal(await addKey(store, verified.guest, key, now), null);
  assert.ok(await addKey(store, verified.guest, { ...key, id: "second" }, now));
  assert.equal(await addKey(store, verified.guest, { ...key, id: "third" }, now), null);
});

test("T21 追加の上限8本は更新時に守られ、登録番号は順序どおり", async () => {
  using db = setup();
  migrate(db);
  const store = sqlite(db);
  let { guest } = await enrolled(store);
  for (let i = 2; i <= 8; i++) guest = (await add(store, guest, `key-${i}`, now + i * 3_000)).guest;
  assert.deepEqual(
    (await listKeys(store, guest, now + 30_000))?.map((row) => row.slot),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  assert.equal(
    await issueKeyChallenge(store, guest, { type: "add" }, "extra", now + 30_000),
    false,
  );
});

test("T21 別接続の並行削除は1件だけ成功し、最後の鍵を残す", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "key-management-"));
  const path = join(dir.path, "accounts.sqlite");
  using db = setup(path);
  migrate(db);
  using secondDb = new DatabaseSync(path);
  const left = sqlite(db);
  const right = sqlite(secondDb);
  const account = await enrolled(left);
  const two = await add(left, account.guest, "second");
  db.prepare(`INSERT INTO sessions (session_id, player_id, generation, expires_at, token_hash)
    SELECT ?, player_id, generation, expires_at, randomblob(32) FROM sessions WHERE session_id = ?`).run(
    "other-session",
    two.guest.sessionId,
  );
  const other = { ...two.guest, sessionId: "other-session" };
  const removeOne = { type: "remove", slot: 1, challenge: "authentication" } as const;
  const removeTwo = { type: "remove", slot: 2, challenge: "authentication" } as const;
  await Promise.all([
    prepareChange(left, two.guest, removeOne),
    prepareChange(right, other, removeTwo),
  ]);
  const [firstKey, secondKey] = await Promise.all([
    findPasskey(left, key.id),
    findPasskey(right, "second"),
  ]);
  assert.ok(firstKey && secondKey);
  const outcomes = await Promise.all([
    reauthenticateKey(left, two.guest, secondKey, 1, removeOne, null, now),
    reauthenticateKey(right, other, firstKey, firstKey.counter + 1, removeTwo, null, now),
  ]);
  assert.equal(outcomes.filter(Boolean).length, 1);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM passkeys WHERE player_id = ?").get(two.guest.playerId)?.n,
    1,
  );
  const winner = outcomes[0] ?? outcomes[1];
  assert.ok(winner);
  assert.equal((await listKeys(left, winner.guest, now))?.length, 1);
});

test("T21 セッション発行障害では削除・カウンタ更新・世代交代を一括で戻す", async () => {
  using db = setup();
  migrate(db);
  const store = sqlite(db);
  const first = await enrolled(store);
  const second = await add(store, first.guest, "second");
  const remove = { type: "remove", slot: 2, challenge: "authentication" } as const;
  await prepareChange(store, second.guest, remove);
  const stored = await findPasskey(store, key.id);
  assert.ok(stored);
  db.exec(
    `CREATE TRIGGER fail_key_change BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'issue failed'); END`,
  );
  await assert.rejects(
    reauthenticateKey(store, second.guest, stored, stored.counter + 1, remove, null, now),
    /issue failed/,
  );
  assert.equal((await listKeys(store, second.guest, now))?.length, 2);
  assert.equal((await findPasskey(store, key.id))?.counter, stored.counter);
  assert.ok(await authenticateGuest(store, second.cookie.split(";")[0], now));
  db.exec("DROP TRIGGER fail_key_change");
  assert.ok(
    await reauthenticateKey(store, second.guest, stored, stored.counter + 1, remove, null, now),
  );
});

test("T21 DB変更と期限満了は消費後の再認証・登録も拒否する", async () => {
  for (const phase of ["reauth", "registration"] as const) {
    for (const revoke of ["generation", "session", "expired", "seat"] as const) {
      using db = setup();
      migrate(db);
      const store = sqlite(db);
      const account = await enrolled(store);
      const change = adding;
      await prepareChange(store, account.guest, change);
      let current = account.guest;
      const stored = await findPasskey(store, key.id);
      assert.ok(stored);
      if (phase === "registration") {
        const verified = await reauthenticateKey(
          store,
          current,
          stored,
          0,
          change,
          "registration",
          now,
        );
        assert.ok(verified);
        current = verified.guest;
        assert.equal(await consumeAddition(store, current, "registration", now), true);
      }
      if (revoke === "generation")
        db.prepare(
          "UPDATE players SET session_generation = session_generation + 1 WHERE player_id = ?",
        ).run(current.playerId);
      if (revoke === "session")
        db.prepare("DELETE FROM sessions WHERE session_id = ?").run(current.sessionId);
      if (revoke === "expired")
        db.prepare("UPDATE sessions SET expires_at = ? WHERE session_id = ?").run(
          now,
          current.sessionId,
        );
      if (revoke === "seat") assert.ok(await createRoom(store, current, now));
      if (phase === "reauth") {
        assert.equal(
          await reauthenticateKey(store, current, stored, 0, change, "registration", now),
          null,
        );
      } else {
        assert.equal(await addKey(store, current, { ...key, id: "second" }, now), null);
      }
      assert.equal(db.prepare("SELECT count(*) AS n FROM passkeys").get()?.n, 1);
    }
  }
  using db = setup();
  migrate(db);
  const store = sqlite(db);
  const account = await enrolled(store);
  const change = adding;
  await prepareChange(store, account.guest, change);
  const stored = await findPasskey(store, key.id);
  assert.ok(stored);
  assert.equal(
    await reauthenticateKey(store, account.guest, stored, 0, change, "registration", now + 120_000),
    null,
  );
  assert.equal(await issueKeyChallenge(store, account.guest, change, "later", now + 120_000), true);
  assert.equal(
    await consumeKeyChallenge(store, account.guest, change, "later", now + 120_000),
    true,
  );
  assert.ok(
    (await reauthenticateKey(
      store,
      account.guest,
      stored,
      0,
      change,
      "registration",
      now + 120_000,
    )) === null,
  );
  const verified = await reauthenticateKey(
    store,
    account.guest,
    stored,
    0,
    { ...change, challenge: "later" },
    "registration",
    now + 120_000,
  );
  assert.ok(verified);
  assert.equal(await consumeAddition(store, verified.guest, "registration", now + 240_000), false);
});

test("T21 上限は認証後に鍵が増えた場合もDBで再判定する", async () => {
  for (const phase of ["reauth", "add"] as const) {
    using db = setup();
    migrate(db);
    const store = sqlite(db);
    const account = await enrolled(store);
    const change = adding;
    await prepareChange(store, account.guest, change);
    const stored = await findPasskey(store, key.id);
    assert.ok(stored);
    let current = account.guest;
    if (phase === "add") {
      const verified = await reauthenticateKey(
        store,
        current,
        stored,
        0,
        change,
        "registration",
        now,
      );
      assert.ok(verified);
      current = verified.guest;
      assert.equal(await consumeAddition(store, current, "registration", now), true);
    }
    const insert = db.prepare(
      "INSERT INTO passkeys (credential_id, player_id, public_key, counter) VALUES (?, ?, ?, 0)",
    );
    for (let i = 2; i <= 8; i++) insert.run(`fixture-${i}`, current.playerId, key.publicKey);
    if (phase === "reauth") {
      assert.equal(
        await reauthenticateKey(store, current, stored, 0, change, "registration", now),
        null,
      );
    } else {
      assert.equal(await addKey(store, current, { ...key, id: "ninth" }, now), null);
    }
    assert.equal(db.prepare("SELECT count(*) AS n FROM passkeys").get()?.n, 8);
  }
});

test("T21 鍵追加・削除と次段チャレンジ保存の障害では全更新を戻す", async () => {
  for (const phase of ["add", "remove", "challenge"] as const) {
    using db = setup();
    migrate(db);
    const store = sqlite(db);
    const account = await enrolled(store);
    let current = account;
    if (phase === "remove") current = await add(store, current.guest, "second");
    const change =
      phase === "remove"
        ? ({ type: "remove", slot: 2, challenge: "authentication" } as const)
        : adding;
    await prepareChange(store, current.guest, change);
    const stored = await findPasskey(store, key.id);
    assert.ok(stored);
    if (phase === "add") {
      const verified = await reauthenticateKey(
        store,
        current.guest,
        stored,
        0,
        change,
        "registration",
        now,
      );
      assert.ok(verified);
      current = verified;
      assert.equal(await consumeAddition(store, current.guest, "registration", now), true);
    }
    if (phase === "remove") {
      db.exec(
        `CREATE TRIGGER fail_phase AFTER DELETE ON passkeys BEGIN SELECT RAISE(ABORT, 'failure'); END`,
      );
    } else if (phase === "challenge") {
      db.exec(
        `CREATE TRIGGER fail_phase BEFORE INSERT ON key_change_challenges WHEN NEW.purpose = 'registration' BEGIN SELECT RAISE(ABORT, 'failure'); END`,
      );
    } else {
      db.exec(
        `CREATE TRIGGER fail_phase BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'failure'); END`,
      );
    }
    if (phase === "add") {
      await assert.rejects(addKey(store, current.guest, { ...key, id: "second" }, now), /failure/);
    } else {
      await assert.rejects(
        reauthenticateKey(
          store,
          current.guest,
          stored,
          stored.counter + 1,
          change,
          phase === "challenge" ? "registration" : null,
          now,
        ),
        /failure/,
      );
    }
    assert.equal((await listKeys(store, current.guest, now))?.length, phase === "remove" ? 2 : 1);
    assert.equal((await findPasskey(store, key.id))?.counter, stored.counter);
    assert.ok(await authenticateGuest(store, current.cookie.split(";")[0], now));
    if (phase === "add")
      assert.equal(db.prepare("SELECT next_slot FROM passkey_slot_sequence").get()?.next_slot, 2);
  }
});
