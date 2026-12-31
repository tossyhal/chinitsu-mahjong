import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { migrate, sqlite } from "../../tests/account-fixtures.ts";
import {
  type AbsenceObservation,
  contradictsReceipts,
  readAbsences,
  recordAbsences,
} from "./absence-observations.ts";

const a: AbsenceObservation = {
  seat: "A",
  playerId: "a",
  reservationId: "reservation-a",
  generation: 3,
  observedAt: 55_100,
};
const b: AbsenceObservation = {
  seat: "B",
  playerId: "b",
  reservationId: "reservation-b",
  generation: 7,
  observedAt: 500,
};
const seat = ({ seat, playerId, reservationId, generation }: AbsenceObservation) => ({
  seat,
  playerId,
  reservationId,
  generation,
});
const input = (observations: readonly AbsenceObservation[], matchId: string | null = "match") => ({
  roomId: "room",
  matchId,
  observations,
});
const query = (seats: readonly ReturnType<typeof seat>[]) => ({
  roomId: "room",
  matchId: "match",
  seats,
});

function setup(db = new DatabaseSync(":memory:")) {
  migrate(db, 27);
  db.exec(`
    UPDATE usage_guard SET checked_at = unixepoch(), status = 'ok';
    UPDATE usage_guard SET stopped = 0;
    INSERT INTO players (player_id, nickname, session_generation) VALUES ('a', 'a', 1), ('b', 'b', 1);
    INSERT INTO seat_reservations (player_id, reservation_id, room_id, seat, expires_at, confirmed, token_hash, code)
      VALUES ('a', 'reservation-a', 'room', 'A', 1, 1, X'01', '123456'),
             ('b', 'reservation-b', 'room', 'B', 1, 1, NULL, NULL);
  `);
  return { db, store: sqlite(db) };
}

function rows(db: DatabaseSync) {
  return db
    .prepare("SELECT * FROM absence_observations ORDER BY reservation_id")
    .all()
    .map((row) => ({ ...row }));
}

function changes(db: DatabaseSync) {
  return db.prepare("SELECT total_changes() AS n").get()!.n;
}

function delayFirst(store: ReturnType<typeof sqlite>) {
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const waiting = new Promise<void>((resolve) => (started = resolve));
  return {
    release,
    waiting,
    store: {
      prepare(sql: string) {
        const prepared = store.prepare(sql);
        return {
          bind(...values: Parameters<ReturnType<typeof store.prepare>["bind"]>) {
            const bound = prepared.bind(...values);
            return {
              async first<T>() {
                started();
                await gate;
                return bound.first<T>();
              },
              all: bound.all,
            };
          },
        };
      },
    },
  };
}

function failFirst(store: ReturnType<typeof sqlite>, afterCommit: boolean) {
  return {
    prepare(sql: string) {
      const prepared = store.prepare(sql);
      return {
        bind(...values: Parameters<ReturnType<typeof store.prepare>["bind"]>) {
          const bound = prepared.bind(...values);
          return {
            async first<T>(): Promise<T | null> {
              if (afterCommit) await bound.first<T>();
              throw Error("response unavailable");
            },
            all: bound.all,
          };
        },
      };
    },
  };
}

test("only beta migration 27 contains the observation table", () => {
  for (const through of [21, 24, 26, 27] as const) {
    using db = new DatabaseSync(":memory:");
    migrate(db, through);
    const row = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
      .get("absence_observations");
    assert.equal(!!row, through === 27);
  }
});

test("records the first observed time in either order and reads both confirmed seats", async (t) => {
  const { db, store } = setup();
  using _close = db;
  assert.equal(await recordAbsences(store, input([{ ...b, observedAt: 900 }], null)), true);
  assert.equal(await recordAbsences(store, input([a, b])), true);
  assert.deepEqual(await readAbsences(store, query([seat(b), seat(a)])), { A: 55_100, B: 500 });
  const beforeRepeat = rows(db);
  const changesBeforeRepeat = Number(changes(db));
  assert.equal(await recordAbsences(store, input([{ ...b, observedAt: 1_000 }])), true);
  t.diagnostic(
    `SQLite changes for accepted unchanged repeat: ${Number(changes(db)) - changesBeforeRepeat}`,
  );
  assert.deepEqual(rows(db), beforeRepeat);
  assert.deepEqual(await readAbsences(store, query([seat(b)])), { B: 500 });
  assert.deepEqual(rows(db), [
    { reservation_id: "reservation-a", match_id: "match", generation: 3, observed_at: 55_100 },
    { reservation_id: "reservation-b", match_id: "match", generation: 7, observed_at: 500 },
  ]);
});

test("either seat can be the first independently detected absence", async () => {
  for (const first of ["A", "B"] as const) {
    const { db, store } = setup();
    using _close = db;
    const observations = [
      { ...a, observedAt: first === "A" ? 500 : 55_100 },
      { ...b, observedAt: first === "B" ? 500 : 55_100 },
    ];
    assert.equal(await recordAbsences(store, input(observations)), true);
    assert.deepEqual(await readAbsences(store, query([seat(a), seat(b)])), {
      A: first === "A" ? 500 : 55_100,
      B: first === "B" ? 500 : 55_100,
    });
  }
});

test("new generations replace only the same known match and stale writes never replace them", async () => {
  const { db, store } = setup();
  using _close = db;
  assert.equal(await recordAbsences(store, input([b], null)), true);
  assert.equal(await recordAbsences(store, input([{ ...b, generation: 8 }], null)), false);
  assert.equal(await recordAbsences(store, input([{ ...b, generation: 8 }])), false);
  assert.equal(await recordAbsences(store, input([b])), true);
  const beforeRollback = changes(db);
  assert.equal(
    await recordAbsences(store, input([{ ...b, generation: 8, observedAt: 499 }])),
    false,
  );
  assert.equal(changes(db), beforeRollback);
  assert.equal(
    await recordAbsences(store, input([{ ...b, generation: 8, observedAt: 1_000 }])),
    true,
  );
  assert.equal(
    await recordAbsences(store, input([{ ...b, generation: 8, observedAt: 1_100 }], null)),
    true,
  );
  assert.equal(rows(db)[0].match_id, "match");
  const before = changes(db);
  assert.equal(await recordAbsences(store, input([b])), false);
  assert.equal(await recordAbsences(store, input([{ ...b, generation: 9 }], null)), false);
  assert.equal(await recordAbsences(store, input([{ ...b, generation: 9 }], "different")), false);
  assert.equal(changes(db), before);
  assert.deepEqual(await readAbsences(store, query([{ ...seat(b), generation: 9 }])), {});
  await assert.rejects(readAbsences(store, query([seat(b)])));
  assert.deepEqual(await readAbsences(store, query([{ ...seat(b), generation: 8 }])), { B: 1_000 });
});

test("a rejected pair writes neither seat, including when the other is new", async () => {
  const { db, store } = setup();
  using _close = db;
  assert.equal(await recordAbsences(store, input([{ ...b, generation: 8 }])), true);
  const before = changes(db);
  assert.equal(await recordAbsences(store, input([a, b])), false);
  assert.equal(await recordAbsences(store, input([a, { ...b, generation: 8 }], "other")), false);
  assert.equal(changes(db), before);
  assert.deepEqual(await readAbsences(store, query([seat(a)])), {});
  db.prepare("UPDATE seat_reservations SET confirmed = 0 WHERE reservation_id = ?").run(
    b.reservationId,
  );
  const after = changes(db);
  assert.equal(await recordAbsences(store, input([a, { ...b, generation: 8 }])), false);
  assert.equal(changes(db), after);
  await assert.rejects(readAbsences(store, query([seat(a), { ...seat(b), generation: 8 }])));
});

test("different match, missing seat and mismatched identity are not clean reads", async () => {
  const { db, store } = setup();
  using _close = db;
  assert.equal(await recordAbsences(store, input([a])), true);
  await assert.rejects(readAbsences(store, { ...query([seat(a)]), matchId: "other" }));
  await assert.rejects(
    readAbsences(store, { ...query([{ ...seat(a), generation: 4 }]), matchId: "other" }),
  );
  assert.deepEqual(await readAbsences(store, query([{ ...seat(a), generation: 4 }])), {});
  for (const changed of [
    { ...seat(a), playerId: "b" },
    { ...seat(a), reservationId: "missing" },
    { ...seat(a), seat: "B" as const },
  ]) {
    await assert.rejects(readAbsences(store, query([changed])));
  }
  await assert.rejects(readAbsences(store, { ...query([seat(a)]), roomId: "other" }));
  const before = changes(db);
  assert.equal(await recordAbsences(store, input([{ ...a, playerId: "b" }])), false);
  assert.equal(changes(db), before);
});

test("invalid arguments and damaged stored values fail explicitly", async () => {
  const { db, store } = setup();
  using _close = db;
  for (const invalid of [
    -1,
    0.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    await assert.rejects(recordAbsences(store, input([{ ...a, observedAt: invalid }])));
    await assert.rejects(recordAbsences(store, input([{ ...a, generation: invalid }])));
    await assert.rejects(readAbsences(store, query([{ ...seat(a), generation: invalid }])));
  }
  for (const invalid of [[], [a, a], [a, b, a]]) {
    await assert.rejects(recordAbsences(store, input(invalid)));
  }
  await assert.rejects(readAbsences(store, query([])));
  await assert.rejects(readAbsences(store, query([seat(a), seat(a)])));
  await assert.rejects(recordAbsences(store, input([a, { ...b, playerId: a.playerId }])));
  await assert.rejects(recordAbsences(store, input([a, { ...b, reservationId: a.reservationId }])));
  await assert.rejects(recordAbsences(store, { ...input([a]), roomId: "" }));
  await assert.rejects(recordAbsences(store, input([a], "")));
  assert.equal(await recordAbsences(store, input([a])), true);
  db.exec("PRAGMA ignore_check_constraints = ON; UPDATE absence_observations SET observed_at = -1");
  const before = rows(db);
  await assert.rejects(readAbsences(store, query([seat(a)])));
  await assert.rejects(recordAbsences(store, input([b, a])));
  assert.deepEqual(rows(db), before);
});

test("missing new table or release marker is an error, not an empty observation", async () => {
  for (const damage of ["table", "marker row", "marker table"] as const) {
    const { db, store } = setup();
    using _close = db;
    if (damage === "table") db.exec("DROP TABLE absence_observations");
    if (damage === "marker row")
      db.exec("DROP TRIGGER beta_receipt_release_no_delete; DELETE FROM beta_receipt_release");
    if (damage === "marker table") db.exec("DROP TABLE beta_receipt_release");
    await assert.rejects(recordAbsences(store, input([a])), damage);
    await assert.rejects(
      recordAbsences(store, input([{ ...a, reservationId: "missing" }])),
      damage,
    );
    await assert.rejects(readAbsences(store, query([seat(a)])), damage);
  }
});

test("late execution cannot overwrite a newer generation or recreate a released seat", async () => {
  const { db, store } = setup();
  using _close = db;
  assert.equal(await recordAbsences(store, input([b])), true);
  const stale = delayFirst(store);
  const old = recordAbsences(stale.store, input([{ ...b, observedAt: 100 }]));
  await stale.waiting;
  assert.equal(
    await recordAbsences(store, input([{ ...b, generation: 8, observedAt: 800 }])),
    true,
  );
  const before = changes(db);
  stale.release();
  assert.equal(await old, false);
  assert.equal(changes(db), before);
  assert.deepEqual(await readAbsences(store, query([{ ...seat(b), generation: 8 }])), { B: 800 });
  const released = delayFirst(store);
  const late = recordAbsences(released.store, input([{ ...b, generation: 8 }]));
  await released.waiting;
  db.prepare("DELETE FROM seat_reservations WHERE reservation_id = ?").run(b.reservationId);
  assert.deepEqual(rows(db), []);
  const after = changes(db);
  released.release();
  assert.equal(await late, false);
  assert.equal(changes(db), after);
  await assert.rejects(readAbsences(store, query([{ ...seat(b), generation: 8 }])));
  db.exec(`INSERT INTO seat_reservations (player_id, reservation_id, room_id, seat, expires_at, confirmed)
    VALUES ('b', 'replacement', 'room', 'B', 1, 1)`);
  const replacement = { ...b, reservationId: "replacement", generation: 1, observedAt: 2_000 };
  assert.equal(await recordAbsences(store, input([replacement])), true);
  const replaced = rows(db);
  assert.equal(await recordAbsences(store, input([{ ...b, generation: 9 }])), false);
  assert.deepEqual(rows(db), replaced);
});

test("a delayed earlier observation in the same generation is retained", async () => {
  const { db, store } = setup();
  using _close = db;
  const delayed = delayFirst(store);
  const earlier = recordAbsences(delayed.store, input([b]));
  await delayed.waiting;
  assert.equal(await recordAbsences(store, input([{ ...b, observedAt: 900 }])), true);
  delayed.release();
  assert.equal(await earlier, true);
  assert.deepEqual(await readAbsences(store, query([seat(b)])), { B: 500 });
});

test("a delayed statement on a separate connection cannot roll back newer evidence", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "absence-observations-"));
  const file = join(dir.path, "db.sqlite");
  const { db, store } = setup(new DatabaseSync(file));
  using _close = db;
  using other = new DatabaseSync(file);
  assert.equal(await recordAbsences(store, input([b])), true);
  const delayed = delayFirst(sqlite(other));
  const stale = recordAbsences(delayed.store, input([b]));
  await delayed.waiting;
  assert.equal(
    await recordAbsences(store, input([{ ...b, generation: 8, observedAt: 900 }])),
    true,
  );
  delayed.release();
  assert.equal(await stale, false);
  assert.deepEqual(await readAbsences(sqlite(other), query([{ ...seat(b), generation: 8 }])), {
    B: 900,
  });
  const delayedRelease = delayFirst(sqlite(other));
  const afterRelease = recordAbsences(delayedRelease.store, input([{ ...b, generation: 8 }]));
  await delayedRelease.waiting;
  db.prepare("DELETE FROM seat_reservations WHERE reservation_id = ?").run(b.reservationId);
  delayedRelease.release();
  assert.equal(await afterRelease, false);
  assert.deepEqual(rows(db), []);
});

test("a pair aborts completely if the second insert fails", async () => {
  const { db, store } = setup();
  using _close = db;
  db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON absence_observations
    WHEN NEW.reservation_id = 'reservation-b' BEGIN SELECT RAISE(ABORT, 'blocked'); END`);
  await assert.rejects(recordAbsences(store, input([a, b])), /blocked/);
  assert.deepEqual(rows(db), []);
});

test("timestamp boundaries are enforced in the API and schema", async () => {
  const { db, store } = setup();
  using _close = db;
  assert.equal(await recordAbsences(store, input([{ ...a, observedAt: 0 }])), true);
  assert.equal(
    await recordAbsences(store, input([{ ...b, observedAt: Number.MAX_SAFE_INTEGER }])),
    true,
  );
  assert.deepEqual(await readAbsences(store, query([seat(a), seat(b)])), {
    A: 0,
    B: Number.MAX_SAFE_INTEGER,
  });
  for (const statement of [
    "UPDATE absence_observations SET generation = -1",
    "UPDATE absence_observations SET generation = 9007199254740992",
    "UPDATE absence_observations SET observed_at = -1",
    "UPDATE absence_observations SET observed_at = 0.5",
    "UPDATE absence_observations SET match_id = ''",
  ])
    assert.throws(() => db.exec(statement), /CHECK/);
});

test("failed responses before and after commit remain explicit and retry converges", async () => {
  for (const afterCommit of [false, true]) {
    const { db, store } = setup();
    using _close = db;
    await assert.rejects(
      recordAbsences(failFirst(store, afterCommit), input([a, b])),
      /response unavailable/,
    );
    assert.deepEqual(
      await readAbsences(store, query([seat(a), seat(b)])),
      afterCommit ? { A: 55_100, B: 500 } : {},
    );
    assert.equal(await recordAbsences(store, input([a, b])), true);
    assert.deepEqual(await readAbsences(store, query([seat(a), seat(b)])), { A: 55_100, B: 500 });
  }
});

test("lost write replies leave committed evidence visible to an independent connection", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "absence-response-"));
  const file = join(dir.path, "db.sqlite");
  const { db, store } = setup(new DatabaseSync(file));
  using _close = db;
  using other = new DatabaseSync(file);
  await assert.rejects(recordAbsences(failFirst(sqlite(other), false), input([a, b])));
  assert.deepEqual(await readAbsences(store, query([seat(a), seat(b)])), {});
  await assert.rejects(recordAbsences(failFirst(sqlite(other), true), input([a, b])));
  assert.deepEqual(await readAbsences(store, query([seat(a), seat(b)])), { A: 55_100, B: 500 });
});

test("read failures never become empty observations", async () => {
  const { db, store } = setup();
  using _close = db;
  assert.equal(await recordAbsences(store, input([b])), true);
  for (const afterRead of [false, true]) {
    const failed = {
      prepare(sql: string) {
        const prepared = store.prepare(sql);
        return {
          bind(...values: Parameters<ReturnType<typeof store.prepare>["bind"]>) {
            const bound = prepared.bind(...values);
            return {
              first: bound.first,
              async all(): Promise<{ results: unknown[] }> {
                if (afterRead) await bound.all();
                throw Error("read unavailable");
              },
            };
          },
        };
      },
    };
    await assert.rejects(readAbsences(failed, query([seat(b)])), /read unavailable/);
    assert.deepEqual(await readAbsences(store, query([seat(b)])), { B: 500 });
  }
});

test("malformed database results cannot be interpreted as clean evidence", async () => {
  const invalid = {
    prepare() {
      return {
        bind() {
          return {
            async first<T>() {
              return { reservation_id: "unexpected" } as T;
            },
            async all() {
              return { results: [] };
            },
          };
        },
      };
    },
  };
  await assert.rejects(recordAbsences(invalid, input([a])));
  await assert.rejects(readAbsences(invalid, query([seat(a)])));
  const contradictory = {
    prepare() {
      return {
        bind() {
          return {
            async first<T>(): Promise<T | null> {
              return null;
            },
            async all() {
              return {
                results: [
                  {
                    seat: "A",
                    marker: 1,
                    live_id: a.reservationId,
                    live_player: a.playerId,
                    live_room: "room",
                    live_seat: "A",
                    live_confirmed: 1,
                    observed_id: null,
                    match_id: null,
                    generation: null,
                    observed_at: 500,
                    generation_type: "null",
                    time_type: "integer",
                  },
                ],
              };
            },
          };
        },
      };
    },
  };
  await assert.rejects(readAbsences(contradictory, query([seat(a)])));
});

test("each pair recording and read uses exactly one primary statement and leaves receipts unchanged", async () => {
  const { db, store } = setup();
  using _close = db;
  const d1Compatible: D1Database extends Parameters<typeof recordAbsences>[0] ? true : false = true;
  assert.equal(d1Compatible, true);
  db.exec(`INSERT INTO resume_receipts (reservation_id, match_id, generation, disconnected_at, received_at)
    VALUES ('reservation-a', 'match', 3, 100, 101)`);
  const receipts = db.prepare("SELECT * FROM resume_receipts").all();
  let prepared = 0;
  const counted = {
    prepare(sql: string) {
      prepared++;
      return store.prepare(sql);
    },
  };
  assert.equal(await recordAbsences(counted, input([a, b])), true);
  assert.equal(prepared, 1);
  assert.deepEqual(await readAbsences(counted, query([seat(a), seat(b)])), { A: 55_100, B: 500 });
  assert.equal(prepared, 2);
  assert.deepEqual(db.prepare("SELECT * FROM resume_receipts").all(), receipts);
});

test("receipts contradict a corrected clock only when the same generation used another time", async () => {
  const clock = (at: number | null, peer: number | null) => ({
    matchId: "match",
    seats: [
      { ...seat(a), disconnectedAt: at },
      { ...seat(b), disconnectedAt: peer },
    ],
  });
  const own = "generation, disconnected_at, received_at";
  const decisive =
    "generation, window_version, decisive_generation, decisive_disconnected_at, decisive_received_at, decisive_peer_reservation_id, decisive_peer_generation, decisive_peer_disconnected_at, decisive_epoch";
  const both =
    "generation, window_version, both_generation, both_disconnected_at, both_peer_reservation_id, both_peer_generation, both_peer_disconnected_at";
  for (const [columns, values, at, peer, expected] of [
    [own, "3, 500, 900", 500, null, false],
    [own, "3, 900, 1000", 500, null, true],
    [own, "2, 900, 1000", 500, null, false],
    [own, "3, NULL, 400", 500, null, false],
    [own, "3, NULL, 600", 500, null, true],
    [decisive, "3, 1, 3, 55000, 60000, 'reservation-b', 7, 500, 0", 55_000, 500, false],
    [decisive, "3, 1, 3, 55000, 60000, 'reservation-b', 7, 500, 0", 54_000, 500, true],
    [decisive, "3, 1, 3, 55000, 60000, 'reservation-b', 7, 500, 0", 55_000, 0, true],
    [decisive, "3, 1, 2, 55000, 60000, 'reservation-b', 6, 500, 0", 0, 0, false],
    [both, "3, 1, 3, 500, 'reservation-b', 7, 55000", 500, 55_000, false],
    [both, "3, 1, 3, 500, 'reservation-b', 7, 55000", 400, 55_000, true],
    [both, "3, 1, 3, 500, 'reservation-b', 7, 55000", 500, 54_000, true],
  ] as const) {
    const { db, store } = setup();
    using _close = db;
    assert.equal(await contradictsReceipts(store, clock(at, peer)), false);
    db.exec(`INSERT INTO resume_receipts (reservation_id, match_id, ${columns})
      VALUES ('reservation-a', 'match', ${values})`);
    assert.equal(await contradictsReceipts(store, clock(at, peer)), expected, `${values} ${at}`);
    const swapped = clock(at, peer);
    swapped.seats.reverse();
    assert.equal(await contradictsReceipts(store, swapped), expected);
    assert.equal(
      await contradictsReceipts(store, { ...clock(at, peer), matchId: "other-match" }),
      true,
    );
  }
  const { db, store } = setup();
  using _close = db;
  await assert.rejects(contradictsReceipts(store, { ...clock(1, 2), seats: [] }));
  await assert.rejects(contradictsReceipts(store, clock(-1, null)));
});
