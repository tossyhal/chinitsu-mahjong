import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { migrate, sqlite } from "../../tests/account-fixtures.ts";
import { activeSeatSession } from "./passkeys.ts";
import { admitResume, resolveDisconnect } from "./resume-receipts.ts";

const key = {
  playerId: "player",
  reservationId: "reservation",
  roomId: "room",
  seat: "B" as const,
  matchId: "match",
  generation: 2,
};
const admission = {
  ...key,
  sessionId: "session",
  sessionGeneration: 7,
  disconnectedAt: 100,
  receivedAt: 150,
};
const decision = { ...key, disconnectedAt: 100, at: 60_100 };

function setup(db = new DatabaseSync(":memory:")) {
  migrate(db, 27);
  db.exec(`
    INSERT INTO players (player_id, nickname, session_generation) VALUES ('player', 'p', 7);
    INSERT INTO sessions (session_id, player_id, generation, expires_at, token_hash)
      VALUES ('session', 'player', 7, 1000000, X'01');
    INSERT INTO seat_reservations (player_id, reservation_id, room_id, seat, expires_at, confirmed)
      VALUES ('player', 'reservation', 'room', 'B', 1, 1);
  `);
  return { db, store: sqlite(db) };
}

function row(db: DatabaseSync) {
  const result = db.prepare("SELECT * FROM resume_receipts").get();
  return result && { ...result };
}

function changes(db: DatabaseSync) {
  return db.prepare("SELECT total_changes() AS n").get()!.n as number;
}

test("an authenticated receipt survives a lost response and a same-generation retry", async () => {
  const { db, store } = setup();
  using _close = db;
  let calls = 0;
  const lost = {
    prepare(sql: string) {
      calls++;
      const statement = store.prepare(sql);
      return {
        bind(...values: Parameters<ReturnType<typeof store.prepare>["bind"]>) {
          const bound = statement.bind(...values);
          return {
            async first<T>() {
              await bound.first<T>();
              throw Error("response lost");
            },
          };
        },
      };
    },
  };
  await assert.rejects(admitResume(lost, admission), /response lost/);
  assert.equal(calls, 1);
  const saved = row(db);
  assert.equal(saved?.received_at, 150);
  assert.equal(await admitResume(store, { ...admission, receivedAt: 170 }), true);
  assert.deepEqual(row(db), saved);
  assert.equal(await resolveDisconnect(store, decision), "protected");
});

test("the admission gate checks the live session, owner, reservation, room, seat and beta", async () => {
  const { db, store } = setup();
  using _close = db;
  assert.equal(await activeSeatSession(store, admission, admission.receivedAt), true);
  for (const wrong of [
    { sessionId: "other" },
    { sessionGeneration: 6 },
    { playerId: "other" },
    { reservationId: "other" },
    { roomId: "other" },
    { seat: "A" as const },
    { receivedAt: 1_000_000 },
  ]) {
    assert.equal(
      await admitResume(store, { ...admission, ...wrong }),
      false,
      JSON.stringify(wrong),
    );
    assert.equal(row(db), undefined);
  }
  db.exec("UPDATE seat_reservations SET confirmed = 0");
  assert.equal(await admitResume(store, admission), false);
  db.exec("UPDATE seat_reservations SET confirmed = 1; UPDATE players SET session_generation = 8");
  assert.equal(await activeSeatSession(store, admission, admission.receivedAt), false);
  assert.equal(await admitResume(store, admission), false);
  db.exec("UPDATE players SET session_generation = 7; DELETE FROM sessions");
  assert.equal(await admitResume(store, admission), false);
  assert.equal(row(db), undefined);
});

test("fencing rejects a delayed write; a committed same-episode receipt wins", async () => {
  const fenced = setup();
  using _fenced = fenced.db;
  assert.equal(await resolveDisconnect(fenced.store, decision), "clear");
  const fence = row(fenced.db);
  assert.equal(fence?.received_at, null);
  assert.equal(await admitResume(fenced.store, admission), false);
  assert.deepEqual(row(fenced.db), fence);
  assert.equal(await resolveDisconnect(fenced.store, decision), "clear");

  const admitted = setup();
  using _admitted = admitted.db;
  assert.equal(await admitResume(admitted.store, admission), true);
  assert.equal(await resolveDisconnect(admitted.store, decision), "protected");
  assert.equal(await resolveDisconnect(admitted.store, decision), "protected");
});

test("implied absence protects only a later saved disconnect of the same generation", async () => {
  const { db, store } = setup();
  using _close = db;
  assert.equal(await admitResume(store, { ...admission, disconnectedAt: null }), true);
  assert.equal(await resolveDisconnect(store, { ...decision, disconnectedAt: 149 }), "clear");
  assert.equal(await resolveDisconnect(store, { ...decision, disconnectedAt: 150 }), "protected");
  assert.equal(await resolveDisconnect(store, { ...decision, disconnectedAt: 200 }), "protected");
  assert.equal(
    await admitResume(store, { ...admission, disconnectedAt: 200, receivedAt: 250 }),
    true,
  );
  assert.equal(row(db)?.disconnected_at, null);
});

test("out-of-order implied admissions retain the earliest absence detection", async () => {
  const { db, store } = setup();
  using _close = db;
  assert.equal(
    await admitResume(store, { ...admission, disconnectedAt: null, receivedAt: 200 }),
    true,
  );
  assert.equal(
    await admitResume(store, { ...admission, disconnectedAt: null, receivedAt: 150 }),
    true,
  );
  assert.equal(
    await admitResume(store, { ...admission, disconnectedAt: null, receivedAt: 180 }),
    true,
  );
  assert.equal(row(db)?.received_at, 150);
  assert.equal(await resolveDisconnect(store, { ...decision, disconnectedAt: 149 }), "clear");
  assert.equal(await resolveDisconnect(store, { ...decision, disconnectedAt: 175 }), "protected");
});

test("same-generation explicit mismatch cannot overwrite or protect another episode", async () => {
  const { db, store } = setup();
  using _close = db;
  assert.equal(await admitResume(store, admission), true);
  const saved = row(db);
  assert.equal(
    await admitResume(store, { ...admission, disconnectedAt: 200, receivedAt: 250 }),
    false,
  );
  assert.equal(await resolveDisconnect(store, { ...decision, disconnectedAt: 200 }), "clear");
  assert.equal(
    await admitResume(store, { ...admission, disconnectedAt: null, receivedAt: 110 }),
    true,
  );
  assert.deepEqual(row(db), saved);
  assert.equal(
    await admitResume(store, { ...admission, disconnectedAt: 200, receivedAt: 260 }),
    false,
  );
  assert.equal(await resolveDisconnect(store, decision), "protected");
});

test("a different same-generation episode cannot replace a fence or register late", async () => {
  const { db, store } = setup();
  using _close = db;
  assert.equal(await resolveDisconnect(store, decision), "clear");
  const fence = row(db);
  assert.equal(await resolveDisconnect(store, { ...decision, disconnectedAt: 200 }), "clear");
  assert.equal(
    await admitResume(store, { ...admission, disconnectedAt: 200, receivedAt: 250 }),
    false,
  );
  assert.deepEqual(row(db), fence);
});

test("newer generations replace older evidence; old operations cannot undo the new fence", async () => {
  const { db, store } = setup();
  using _close = db;
  assert.equal(await admitResume(store, admission), true);
  const later = { ...decision, generation: 3, disconnectedAt: 300 };
  assert.equal(await resolveDisconnect(store, later), "clear");
  const saved = row(db);
  assert.equal(saved?.generation, 3);
  assert.equal(await admitResume(store, admission), false);
  assert.equal(await resolveDisconnect(store, decision), "clear");
  assert.deepEqual(row(db), saved);
  assert.equal(
    await admitResume(store, { ...admission, generation: 3, disconnectedAt: 300, receivedAt: 350 }),
    false,
  );
  assert.equal(
    await admitResume(store, { ...admission, generation: 4, disconnectedAt: 400, receivedAt: 450 }),
    true,
  );
  assert.equal(
    await resolveDisconnect(store, { ...decision, generation: 4, disconnectedAt: 400 }),
    "protected",
  );
});

test("concurrent connections fence delayed writes and retain committed receipts", async () => {
  for (const order of ["fence", "receipt", "implicit"] as const) {
    using dir = mkdtempDisposableSync(join(tmpdir(), "resume-race-"));
    const path = join(dir.path, "test.db");
    const { db, store } = setup(new DatabaseSync(path));
    using _close = db;
    using other = new DatabaseSync(path);
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const waiting = new Promise<void>((resolve) => (started = resolve));
    let calls = 0;
    const delayed = {
      prepare(sql: string) {
        calls++;
        const statement = store.prepare(sql);
        return {
          bind(...values: Parameters<ReturnType<typeof store.prepare>["bind"]>) {
            const bound = statement.bind(...values);
            return {
              async first<T>() {
                started();
                await gate;
                return bound.first<T>();
              },
            };
          },
        };
      },
    };
    if (order === "fence") {
      const pending = admitResume(delayed, admission);
      await waiting;
      assert.equal(await resolveDisconnect(sqlite(other), decision), "clear");
      release();
      assert.equal(await pending, false);
    } else if (order === "receipt") {
      assert.equal(await admitResume(store, admission), true);
      const pending = resolveDisconnect(delayed, decision);
      await waiting;
      assert.equal(await admitResume(sqlite(other), admission), true);
      release();
      assert.equal(await pending, "protected");
    } else {
      const pending = admitResume(delayed, { ...admission, disconnectedAt: null, receivedAt: 150 });
      await waiting;
      assert.equal(
        await admitResume(sqlite(other), { ...admission, disconnectedAt: null, receivedAt: 200 }),
        true,
      );
      release();
      assert.equal(await pending, true);
      assert.equal(
        await resolveDisconnect(sqlite(other), { ...decision, disconnectedAt: 175 }),
        "protected",
      );
    }
    assert.equal(calls, 1);
  }
});

test("fence response loss and write failures retain a retryable decision", async () => {
  const { db, store } = setup();
  using _close = db;
  let calls = 0;
  const lost = {
    prepare(sql: string) {
      calls++;
      const statement = store.prepare(sql);
      return {
        bind(...values: Parameters<ReturnType<typeof store.prepare>["bind"]>) {
          const bound = statement.bind(...values);
          return {
            async first<T>() {
              await bound.first<T>();
              throw Error("response lost");
            },
          };
        },
      };
    },
  };
  await assert.rejects(resolveDisconnect(lost, decision), /response lost/);
  assert.equal(calls, 1);
  assert.equal(await admitResume(store, admission), false);
  assert.equal(await resolveDisconnect(store, decision), "clear");
  db.exec(
    `CREATE TRIGGER fail_receipt BEFORE UPDATE ON resume_receipts BEGIN SELECT RAISE(ABORT, 'write failed'); END`,
  );
  await assert.rejects(resolveDisconnect(store, decision), /write failed/);
  db.exec("DROP TRIGGER fail_receipt");
  assert.equal(await resolveDisconnect(store, decision), "clear");
});

test("invalid database responses and impossible receipt chronology do not authorize or clear", async () => {
  const malformed = {
    prepare() {
      return { bind: () => ({ first: async <T>() => ({}) as T }) };
    },
  };
  await assert.rejects(admitResume(malformed, admission));
  await assert.rejects(resolveDisconnect(malformed, decision));
  const { db, store } = setup();
  using _close = db;
  assert.equal(await admitResume(store, admission), true);
  await assert.rejects(resolveDisconnect(store, { ...decision, at: 140 }), /chronology/);
  assert.equal(await resolveDisconnect(store, decision), "protected");
});

test("a committed timely receipt remains evidence after session revocation but cannot authorize a retry", async () => {
  const { db, store } = setup();
  using _close = db;
  assert.equal(await admitResume(store, admission), true);
  db.exec("DELETE FROM sessions");
  assert.equal(await admitResume(store, admission), false);
  assert.equal(await resolveDisconnect(store, decision), "protected");
});

test("unknown reservations, match mismatches and database failures never produce a clear decision", async () => {
  const { db, store } = setup();
  using _close = db;
  for (const wrong of [
    { playerId: "other" },
    { reservationId: "other" },
    { roomId: "other" },
    { seat: "A" as const },
  ]) {
    await assert.rejects(resolveDisconnect(store, { ...decision, ...wrong }));
  }
  assert.equal(row(db), undefined);
  assert.equal(await admitResume(store, admission), true);
  await assert.rejects(resolveDisconnect(store, { ...decision, matchId: "other" }));
  assert.equal(await admitResume(store, { ...admission, matchId: "other", generation: 3 }), false);
  assert.equal(row(db)?.match_id, "match");
  db.exec("DROP TABLE resume_receipts");
  await assert.rejects(admitResume(store, admission));
  await assert.rejects(resolveDisconnect(store, decision));
  const missingBeta = setup();
  using _missingBeta = missingBeta.db;
  missingBeta.db.exec("DROP TABLE beta_receipt_release");
  await assert.rejects(admitResume(missingBeta.store, admission));
  await assert.rejects(resolveDisconnect(missingBeta.store, decision));
});

test("unconfirmed and released seats never produce a clear decision", async () => {
  const { db, store } = setup();
  using _close = db;
  db.exec("UPDATE seat_reservations SET confirmed = 0");
  await assert.rejects(resolveDisconnect(store, decision));
  db.exec("DELETE FROM seat_reservations");
  await assert.rejects(resolveDisconnect(store, decision));
  assert.equal(row(db), undefined);
});

test("seat release erases the receipt and an old reservation cannot affect a new seat", async () => {
  const { db, store } = setup();
  using _close = db;
  assert.equal(await admitResume(store, admission), true);
  db.exec("DELETE FROM seat_reservations WHERE reservation_id = 'reservation'");
  assert.equal(row(db), undefined);
  db.exec(`INSERT INTO seat_reservations (player_id, reservation_id, room_id, seat, expires_at, confirmed)
    VALUES ('player', 'replacement', 'room', 'B', 1, 1)`);
  assert.equal(await admitResume(store, admission), false);
  await assert.rejects(resolveDisconnect(store, decision));
  assert.equal(row(db), undefined);
});

test("one row per seat and bounded writes for admitted, fenced, duplicate and stale operations", async () => {
  const { db, store } = setup();
  using _close = db;
  const initial = changes(db);
  assert.equal(await admitResume(store, admission), true);
  assert.equal(changes(db) - initial, 1);
  assert.equal(await admitResume(store, admission), true);
  assert.equal(changes(db) - initial, 2);
  assert.equal(await admitResume(store, { ...admission, generation: 1 }), false);
  assert.equal(changes(db) - initial, 2);
  assert.equal(await resolveDisconnect(store, decision), "protected");
  assert.equal(changes(db) - initial, 3);
  assert.equal(await resolveDisconnect(store, { ...decision, generation: 3 }), "clear");
  assert.equal(changes(db) - initial, 4);
  assert.equal(await admitResume(store, { ...admission, generation: 3 }), false);
  assert.equal(changes(db) - initial, 4);
  assert.equal(db.prepare("SELECT count(*) AS n FROM resume_receipts").get()?.n, 1);
  assert.deepEqual(
    db
      .prepare("PRAGMA table_info(resume_receipts)")
      .all()
      .map((column) => column.name),
    ["reservation_id", "match_id", "generation", "disconnected_at", "received_at"],
  );
});
