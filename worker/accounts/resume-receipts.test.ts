import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { migrate, sqlite } from "../../tests/account-fixtures.ts";
import { activeSeatSession } from "./passkeys.ts";
import {
  admitResume,
  advanceResumeWindow,
  readDecisiveResume,
  readResumeWindow,
  resolveDisconnect,
} from "./resume-receipts.ts";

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

function setupPair(returningSeat: "A" | "B" = "B", db = new DatabaseSync(":memory:")) {
  migrate(db, 27);
  db.exec(`
    UPDATE usage_guard SET checked_at = unixepoch(), status = 'ok';
    UPDATE usage_guard SET stopped = 0;
    INSERT INTO players (player_id, nickname, session_generation) VALUES ('a', 'a', 7), ('b', 'b', 8);
    INSERT INTO sessions (session_id, player_id, generation, expires_at, token_hash)
      VALUES ('session-a', 'a', 7, 1000000, X'01'), ('session-b', 'b', 8, 1000000, X'02');
    INSERT INTO seat_reservations (player_id, reservation_id, room_id, seat, expires_at, confirmed, token_hash, code)
      VALUES ('a', 'reservation-a', 'room', 'A', 1, 1, X'03', '123456'),
             ('b', 'reservation-b', 'room', 'B', 1, 1, NULL, NULL);
  `);
  const a = {
    playerId: "a",
    reservationId: "reservation-a",
    roomId: "room",
    seat: "A" as const,
    matchId: "match",
    generation: 5,
    sessionId: "session-a",
    sessionGeneration: 7,
  };
  const b = {
    playerId: "b",
    reservationId: "reservation-b",
    roomId: "room",
    seat: "B" as const,
    matchId: "match",
    generation: 2,
    sessionId: "session-b",
    sessionGeneration: 8,
  };
  const returning = returningSeat === "A" ? a : b;
  const overdue = returningSeat === "A" ? b : a;
  const peer = { generation: overdue.generation, disconnectedAt: 100 };
  return {
    db,
    store: sqlite(db),
    returning,
    overdue,
    peer,
    prior: { ...returning, disconnectedAt: 55_100, receivedAt: 59_000 },
    crossing: { ...returning, disconnectedAt: 55_100, receivedAt: 62_100, peer },
    query: { ...returning, disconnectedAt: 55_100, peer },
    latePeer: { ...overdue, disconnectedAt: 100, receivedAt: 63_100 },
  };
}

function windowInputs(pair: ReturnType<typeof setupPair>, at = 62_500) {
  const later = {
    reservationId: pair.returning.reservationId,
    generation: pair.returning.generation,
    disconnectedAt: 55_100,
  };
  return {
    crossing: {
      ...pair.crossing,
      peer: { ...pair.peer, reservationId: pair.overdue.reservationId },
    },
    read: {
      ...pair.query,
      peer: { ...pair.peer, reservationId: pair.overdue.reservationId },
    },
    advance: { ...pair.overdue, disconnectedAt: 100, at, peer: later, windowVersion: 0 },
    decision: {
      ...pair.overdue,
      disconnectedAt: 100,
      at: pair.crossing.receivedAt,
      decisive: later,
    },
  };
}

function row(db: DatabaseSync) {
  const result = db.prepare("SELECT * FROM resume_receipts").get();
  return result && { ...result };
}

function changes(db: DatabaseSync) {
  return db.prepare("SELECT total_changes() AS n").get()!.n as number;
}

function delayFirst(store: ReturnType<typeof sqlite>) {
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const waiting = new Promise<void>((resolve) => (started = resolve));
  return {
    waiting,
    release,
    store: {
      prepare(sql: string) {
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
    },
  };
}

test("positive resolution at the exact deadline requires matching committed crossing evidence", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    const decision = {
      ...pair.overdue,
      disconnectedAt: 100,
      at: 60_100,
      decisive: {
        reservationId: pair.returning.reservationId,
        generation: pair.returning.generation,
        disconnectedAt: 55_100,
      },
    };
    const before = changes(pair.db);
    await assert.rejects(resolveDisconnect(pair.store, decision));
    assert.equal(changes(pair.db), before);
    assert.equal(await admitResume(pair.store, { ...pair.crossing, receivedAt: 60_100 }), true);
    const admitted = changes(pair.db);
    await assert.rejects(
      resolveDisconnect(pair.store, {
        ...decision,
        decisive: { ...decision.decisive, reservationId: "other" },
      }),
    );
    assert.equal(changes(pair.db), admitted);
    assert.equal(await resolveDisconnect(pair.store, decision), "clear");
    assert.equal(await resolveDisconnect(pair.store, decision), "clear");
  }
});

test("an authenticated earlier-seat admission invalidates a previously observed window", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    const stale = { ...windowInputs(pair).crossing, windowVersion: 0 };
    assert.equal(
      await admitResume(pair.store, { ...pair.latePeer, receivedAt: 62_500, windowVersion: 0 }),
      true,
    );
    const before = changes(pair.db);
    assert.equal(await admitResume(pair.store, stale), false);
    assert.equal(changes(pair.db), before);
    assert.equal(await readDecisiveResume(pair.store, pair.query), null);
    assert.equal(
      await admitResume(pair.store, { ...stale, receivedAt: 62_500, windowVersion: 1 }),
      true,
    );
    assert.equal(await readDecisiveResume(pair.store, pair.query), 62_500);
  }
});

test("a window advance rejects a delayed crossing but a fresh same-millisecond crossing succeeds", async () => {
  for (const seat of ["A", "B"] as const) {
    using dir = mkdtempDisposableSync(join(tmpdir(), "resume-window-"));
    const pair = setupPair(seat, new DatabaseSync(join(dir.path, "test.db")));
    using _close = pair.db;
    using other = new DatabaseSync(join(dir.path, "test.db"));
    const otherStore = sqlite(other);
    const inputs = windowInputs(pair);
    assert.deepEqual(await readResumeWindow(otherStore, inputs.read), {
      receivedAt: null,
      version: 0,
    });
    const delayed = delayFirst(pair.store);
    const pending = admitResume(delayed.store, { ...inputs.crossing, windowVersion: 0 });
    await delayed.waiting;
    await advanceResumeWindow(otherStore, inputs.advance);
    assert.deepEqual(await readResumeWindow(otherStore, inputs.read), {
      receivedAt: null,
      version: 1,
    });
    const before = changes(pair.db);
    delayed.release();
    assert.equal(await pending, false);
    assert.equal(changes(pair.db), before);
    assert.equal(
      pair.db
        .prepare("SELECT count(*) AS n FROM resume_receipts WHERE reservation_id = ?")
        .get(pair.returning.reservationId)?.n,
      0,
    );
    assert.equal(
      await admitResume(otherStore, { ...inputs.crossing, receivedAt: 62_500, windowVersion: 1 }),
      true,
    );
    assert.deepEqual(await readResumeWindow(otherStore, inputs.read), {
      receivedAt: 62_500,
      version: 1,
    });
    assert.equal(await resolveDisconnect(otherStore, { ...inputs.decision, at: 62_500 }), "clear");
  }
});

test("a crossing committed before a delayed advance wins without a version write", async () => {
  for (const seat of ["A", "B"] as const) {
    using dir = mkdtempDisposableSync(join(tmpdir(), "resume-window-before-"));
    const pair = setupPair(seat, new DatabaseSync(join(dir.path, "test.db")));
    using _close = pair.db;
    using other = new DatabaseSync(join(dir.path, "test.db"));
    const otherStore = sqlite(other);
    const inputs = windowInputs(pair);
    assert.deepEqual(await readResumeWindow(otherStore, inputs.read), {
      receivedAt: null,
      version: 0,
    });
    const delayed = delayFirst(pair.store);
    const pending = advanceResumeWindow(delayed.store, inputs.advance);
    await delayed.waiting;
    assert.equal(await admitResume(otherStore, { ...inputs.crossing, windowVersion: 0 }), true);
    const before = changes(pair.db);
    delayed.release();
    await assert.rejects(pending);
    assert.equal(changes(pair.db), before);
    assert.deepEqual(await readResumeWindow(otherStore, inputs.read), {
      receivedAt: 62_100,
      version: 0,
    });
    assert.equal(await resolveDisconnect(otherStore, inputs.decision), "clear");
  }
});

test("window versions survive lost replies, repeated advances and same-time retries", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    const inputs = windowInputs(pair);
    const lost = {
      prepare(sql: string) {
        const statement = pair.store.prepare(sql);
        return {
          bind(...values: Parameters<ReturnType<typeof pair.store.prepare>["bind"]>) {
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
    await assert.rejects(advanceResumeWindow(lost, inputs.advance), /response lost/);
    assert.deepEqual(await readResumeWindow(pair.store, inputs.read), {
      receivedAt: null,
      version: 1,
    });
    const after = changes(pair.db);
    await assert.rejects(advanceResumeWindow(pair.store, inputs.advance));
    assert.equal(await admitResume(pair.store, { ...inputs.crossing, windowVersion: 0 }), false);
    assert.equal(changes(pair.db), after);
    await advanceResumeWindow(pair.store, { ...inputs.advance, windowVersion: 1 });
    assert.deepEqual(await readResumeWindow(pair.store, inputs.read), {
      receivedAt: null,
      version: 2,
    });
    for (const version of [0, 1]) {
      const before = changes(pair.db);
      assert.equal(
        await admitResume(pair.store, { ...inputs.crossing, windowVersion: version }),
        false,
      );
      assert.equal(changes(pair.db), before);
    }
    assert.equal(
      await admitResume(pair.store, { ...inputs.crossing, receivedAt: 62_500, windowVersion: 2 }),
      true,
    );
    assert.deepEqual(await readResumeWindow(pair.store, inputs.read), {
      receivedAt: 62_500,
      version: 2,
    });
  }
});

test("version-only rows neither authorize nor fence an ordinary earlier-seat receipt", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    const inputs = windowInputs(pair);
    await advanceResumeWindow(pair.store, inputs.advance);
    const saved = pair.db
      .prepare("SELECT * FROM resume_receipts WHERE reservation_id = ?")
      .get(pair.overdue.reservationId);
    assert.equal(saved?.disconnected_at, null);
    assert.equal(saved?.received_at, null);
    assert.equal(saved?.window_version, 1);
    const before = changes(pair.db);
    assert.equal(
      await admitResume(pair.store, { ...pair.latePeer, sessionId: "bad", windowVersion: 1 }),
      false,
    );
    assert.equal(changes(pair.db), before);
    assert.equal(
      await admitResume(pair.store, { ...pair.latePeer, receivedAt: 62_500, windowVersion: 1 }),
      true,
    );
    assert.deepEqual(await readResumeWindow(pair.store, inputs.read), {
      receivedAt: null,
      version: 2,
    });
    assert.equal(await admitResume(pair.store, { ...inputs.crossing, windowVersion: 1 }), false);
    assert.equal(
      await admitResume(pair.store, { ...inputs.crossing, receivedAt: 62_500, windowVersion: 2 }),
      true,
    );
    assert.equal(
      await resolveDisconnect(pair.store, { ...inputs.decision, at: 62_500 }),
      "protected",
    );
  }
});

test("a version-only row becomes an actual clear fence when the deadline is resolved", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    const inputs = windowInputs(pair);
    await advanceResumeWindow(pair.store, inputs.advance);
    const decision = { ...pair.overdue, disconnectedAt: 100, at: 60_100 };
    assert.equal(await resolveDisconnect(pair.store, decision), "clear");
    assert.equal(await resolveDisconnect(pair.store, decision), "clear");
    const saved = pair.db
      .prepare("SELECT * FROM resume_receipts WHERE reservation_id = ?")
      .get(pair.overdue.reservationId);
    assert.equal(saved?.disconnected_at, 100);
    assert.equal(saved?.received_at, null);
    assert.equal(saved?.window_version, 1);
    const before = changes(pair.db);
    assert.equal(await admitResume(pair.store, { ...pair.latePeer, windowVersion: 1 }), false);
    assert.equal(changes(pair.db), before);
  }
});

test("a delayed older decision cannot convert a newer version-only row into a fence", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    const inputs = windowInputs(pair);
    await advanceResumeWindow(pair.store, inputs.advance);
    const before = changes(pair.db);
    await assert.rejects(
      resolveDisconnect(pair.store, {
        ...pair.overdue,
        generation: pair.overdue.generation - 1,
        disconnectedAt: 100,
        at: 60_100,
      }),
    );
    assert.equal(changes(pair.db), before);
    assert.equal(
      await admitResume(pair.store, { ...inputs.crossing, receivedAt: 62_500, windowVersion: 1 }),
      true,
    );
    assert.equal(await resolveDisconnect(pair.store, { ...inputs.decision, at: 62_500 }), "clear");
  }
});

test("advancing retains an earlier admitted receipt through the both-missing fence", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    const inputs = windowInputs(pair);
    assert.equal(await admitResume(pair.store, { ...pair.latePeer, receivedAt: 59_000 }), true);
    await advanceResumeWindow(pair.store, inputs.advance);
    assert.equal(
      await resolveDisconnect(pair.store, {
        ...pair.overdue,
        disconnectedAt: 100,
        at: 65_100,
        bothMissing: inputs.advance.peer,
      }),
      "protected",
    );
    const saved = pair.db
      .prepare("SELECT * FROM resume_receipts WHERE reservation_id = ?")
      .get(pair.overdue.reservationId);
    assert.equal(saved?.received_at, 59_000);
    assert.equal(saved?.window_version, 1);
  }
});

test("positive CAS rejects changed evidence and freezes the exact earlier crossing", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    const inputs = windowInputs(pair);
    assert.equal(await admitResume(pair.store, { ...pair.crossing, receivedAt: 63_100 }), true);
    assert.deepEqual(await readResumeWindow(pair.store, inputs.read), {
      receivedAt: 63_100,
      version: 0,
    });
    assert.equal(await admitResume(pair.store, pair.crossing), true);
    const before = changes(pair.db);
    for (const wrong of [
      { at: 63_100 },
      { decisive: { ...inputs.decision.decisive, generation: pair.returning.generation + 1 } },
      { decisive: { ...inputs.decision.decisive, disconnectedAt: 55_101 } },
      { decisive: { ...inputs.decision.decisive, reservationId: "other" } },
    ]) {
      await assert.rejects(resolveDisconnect(pair.store, { ...inputs.decision, ...wrong }));
      assert.equal(changes(pair.db), before);
    }
    assert.equal(await resolveDisconnect(pair.store, inputs.decision), "clear");
    const sealed = changes(pair.db);
    assert.equal(await admitResume(pair.store, { ...pair.crossing, receivedAt: 62_000 }), false);
    assert.equal(changes(pair.db), sealed);
    assert.equal(await resolveDisconnect(pair.store, inputs.decision), "clear");
    assert.deepEqual(await readResumeWindow(pair.store, inputs.read), {
      receivedAt: 62_100,
      version: 0,
    });
  }
});

test("a positive CAS keeps exact evidence across failure before or after commit", async () => {
  for (const seat of ["A", "B"] as const) {
    for (const afterCommit of [false, true]) {
      const pair = setupPair(seat);
      using _close = pair.db;
      const inputs = windowInputs(pair);
      assert.equal(
        await admitResume(pair.store, {
          ...inputs.crossing,
          receivedAt: 63_100,
          windowVersion: 0,
        }),
        true,
      );
      const failing = {
        prepare(sql: string) {
          const statement = pair.store.prepare(sql);
          return {
            bind(...values: Parameters<ReturnType<typeof pair.store.prepare>["bind"]>) {
              const bound = statement.bind(...values);
              return {
                async first<T>() {
                  if (afterCommit) await bound.first<T>();
                  throw Error("response lost");
                },
              };
            },
          };
        },
      };
      const later = { ...inputs.decision, at: 63_100 };
      await assert.rejects(resolveDisconnect(failing, later), /response lost/);
      const before = changes(pair.db);
      const admitted = await admitResume(pair.store, { ...inputs.crossing, windowVersion: 0 });
      assert.equal(admitted, !afterCommit);
      if (afterCommit) {
        assert.equal(changes(pair.db), before);
        assert.deepEqual(await readResumeWindow(pair.store, inputs.read), {
          receivedAt: 63_100,
          version: 0,
        });
        assert.equal(await resolveDisconnect(pair.store, later), "clear");
      } else {
        const afterAdmission = changes(pair.db);
        await assert.rejects(resolveDisconnect(pair.store, later));
        assert.equal(changes(pair.db), afterAdmission);
        assert.equal(await resolveDisconnect(pair.store, inputs.decision), "clear");
      }
    }
  }
});

test("an earlier-seat admission failure invalidates the old version only after commit", async () => {
  for (const seat of ["A", "B"] as const) {
    for (const afterCommit of [false, true]) {
      const pair = setupPair(seat);
      using _close = pair.db;
      const inputs = windowInputs(pair);
      const failing = {
        prepare(sql: string) {
          const statement = pair.store.prepare(sql);
          return {
            bind(...values: Parameters<ReturnType<typeof pair.store.prepare>["bind"]>) {
              const bound = statement.bind(...values);
              return {
                async first<T>() {
                  if (afterCommit) await bound.first<T>();
                  throw Error("response lost");
                },
              };
            },
          };
        },
      };
      await assert.rejects(
        admitResume(failing, {
          ...pair.latePeer,
          receivedAt: 62_500,
          windowVersion: 0,
        }),
        /response lost/,
      );
      const before = changes(pair.db);
      const admitted = await admitResume(pair.store, { ...inputs.crossing, windowVersion: 0 });
      assert.equal(admitted, !afterCommit);
      if (afterCommit) {
        assert.equal(changes(pair.db), before);
        assert.deepEqual(await readResumeWindow(pair.store, inputs.read), {
          receivedAt: null,
          version: 1,
        });
        assert.equal(
          await admitResume(pair.store, {
            ...inputs.crossing,
            receivedAt: 62_500,
            windowVersion: 1,
          }),
          true,
        );
        assert.equal(
          await resolveDisconnect(pair.store, { ...inputs.decision, at: 62_500 }),
          "protected",
        );
      } else {
        assert.equal(await resolveDisconnect(pair.store, inputs.decision), "clear");
      }
    }
  }
});

test("versioned admission binds the peer reservation observed by the window read", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    const inputs = windowInputs(pair);
    assert.deepEqual(await readResumeWindow(pair.store, inputs.read), {
      receivedAt: null,
      version: 0,
    });
    const before = changes(pair.db);
    await assert.rejects(admitResume(pair.store, { ...pair.crossing, windowVersion: 0 }));
    assert.equal(
      await admitResume(pair.store, {
        ...inputs.crossing,
        peer: { ...inputs.crossing.peer, reservationId: "other" },
        windowVersion: 0,
      }),
      false,
    );
    assert.equal(changes(pair.db), before);
    pair.db
      .prepare("DELETE FROM seat_reservations WHERE reservation_id = ?")
      .run(pair.overdue.reservationId);
    pair.db
      .prepare(`INSERT INTO seat_reservations
      (player_id, reservation_id, room_id, seat, expires_at, confirmed, token_hash, code)
      VALUES (?, 'replacement', 'room', ?, 1, 1, ?, ?)`)
      .run(
        pair.overdue.playerId,
        pair.overdue.seat,
        pair.overdue.seat === "A" ? new Uint8Array([4]) : null,
        pair.overdue.seat === "A" ? "654321" : null,
      );
    const replaced = changes(pair.db);
    assert.equal(await admitResume(pair.store, { ...inputs.crossing, windowVersion: 0 }), false);
    assert.equal(changes(pair.db), replaced);
    await assert.rejects(readResumeWindow(pair.store, inputs.read));
    const fresh = {
      ...inputs.crossing,
      peer: { ...inputs.crossing.peer, reservationId: "replacement" },
      windowVersion: 0,
    };
    assert.equal(await admitResume(pair.store, fresh), true);
  }
});

test("a late earlier-seat admission cannot undo an advance or a newer generation", async () => {
  for (const seat of ["A", "B"] as const) {
    using dir = mkdtempDisposableSync(join(tmpdir(), "resume-window-old-a-"));
    const pair = setupPair(seat, new DatabaseSync(join(dir.path, "test.db")));
    using _close = pair.db;
    using other = new DatabaseSync(join(dir.path, "test.db"));
    const otherStore = sqlite(other);
    const inputs = windowInputs(pair);
    const delayed = delayFirst(pair.store);
    const pending = admitResume(delayed.store, {
      ...pair.latePeer,
      receivedAt: 62_500,
      windowVersion: 0,
    });
    await delayed.waiting;
    await advanceResumeWindow(otherStore, inputs.advance);
    assert.equal(
      await admitResume(otherStore, {
        ...pair.latePeer,
        generation: pair.overdue.generation + 1,
        disconnectedAt: 70_000,
        receivedAt: 70_100,
      }),
      true,
    );
    const before = changes(pair.db);
    delayed.release();
    assert.equal(await pending, false);
    assert.equal(changes(pair.db), before);
    assert.equal(await admitResume(otherStore, { ...inputs.crossing, windowVersion: 1 }), false);
    assert.deepEqual(await readResumeWindow(otherStore, inputs.read), {
      receivedAt: null,
      version: 1,
    });
  }
});

test("a late positive CAS does not alter a newer earlier-seat generation", async () => {
  for (const seat of ["A", "B"] as const) {
    using dir = mkdtempDisposableSync(join(tmpdir(), "resume-positive-old-"));
    const pair = setupPair(seat, new DatabaseSync(join(dir.path, "test.db")));
    using _close = pair.db;
    using other = new DatabaseSync(join(dir.path, "test.db"));
    const otherStore = sqlite(other);
    const inputs = windowInputs(pair);
    assert.equal(await admitResume(otherStore, inputs.crossing), true);
    const delayed = delayFirst(pair.store);
    const pending = resolveDisconnect(delayed.store, inputs.decision);
    await delayed.waiting;
    assert.equal(
      await admitResume(otherStore, {
        ...pair.latePeer,
        generation: pair.overdue.generation + 1,
        disconnectedAt: 70_000,
        receivedAt: 70_100,
      }),
      true,
    );
    const before = changes(pair.db);
    delayed.release();
    await assert.rejects(pending);
    assert.equal(changes(pair.db), before);
    assert.equal(await readDecisiveResume(otherStore, pair.query), 62_100);
  }
});

test("an advance before-commit failure leaves the original version open", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    const inputs = windowInputs(pair);
    pair.db.exec(`CREATE TRIGGER fail_window BEFORE INSERT ON resume_receipts
      WHEN NEW.window_version > 0 BEGIN SELECT RAISE(ABORT, 'window failed'); END`);
    const before = changes(pair.db);
    await assert.rejects(advanceResumeWindow(pair.store, inputs.advance), /window failed/);
    assert.equal(changes(pair.db), before);
    pair.db.exec("DROP TRIGGER fail_window");
    assert.deepEqual(await readResumeWindow(pair.store, inputs.read), {
      receivedAt: null,
      version: 0,
    });
    assert.equal(await admitResume(pair.store, { ...inputs.crossing, windowVersion: 0 }), true);
    const admitted = changes(pair.db);
    await assert.rejects(advanceResumeWindow(pair.store, inputs.advance));
    assert.equal(changes(pair.db), admitted);
    assert.equal(await resolveDisconnect(pair.store, inputs.decision), "clear");
  }
});

test("a version-only row is not a previous both-missing fence for either seat", async () => {
  for (const seat of ["A", "B"] as const) {
    for (const versionOwner of ["earlier", "later"] as const) {
      const pair = setupPair(seat);
      using _close = pair.db;
      const inputs = windowInputs(pair);
      await advanceResumeWindow(pair.store, inputs.advance);
      const decision =
        versionOwner === "earlier"
          ? { ...pair.overdue, disconnectedAt: 100, at: 65_100, bothMissing: inputs.advance.peer }
          : {
              ...pair.returning,
              disconnectedAt: 100,
              at: 65_100,
              bothMissing: {
                reservationId: pair.overdue.reservationId,
                generation: pair.overdue.generation,
                disconnectedAt: 55_100,
              },
            };
      assert.equal(await resolveDisconnect(pair.store, decision), "clear");
      assert.equal(await resolveDisconnect(pair.store, decision), "clear");
    }
  }
});

test("the window version never wraps and malformed results never authorize", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    const inputs = windowInputs(pair);
    await advanceResumeWindow(pair.store, inputs.advance);
    pair.db
      .prepare("UPDATE resume_receipts SET window_version = ? WHERE reservation_id = ?")
      .run(Number.MAX_SAFE_INTEGER, pair.overdue.reservationId);
    assert.deepEqual(await readResumeWindow(pair.store, inputs.read), {
      receivedAt: null,
      version: Number.MAX_SAFE_INTEGER,
    });
    const before = changes(pair.db);
    await assert.rejects(
      advanceResumeWindow(pair.store, {
        ...inputs.advance,
        windowVersion: Number.MAX_SAFE_INTEGER,
      }),
    );
    assert.equal(
      await admitResume(pair.store, { ...pair.latePeer, windowVersion: Number.MAX_SAFE_INTEGER }),
      false,
    );
    assert.equal(changes(pair.db), before);
    const malformed = { prepare: () => ({ bind: () => ({ first: async <T>() => ({}) as T }) }) };
    await assert.rejects(readResumeWindow(malformed, inputs.read));
    await assert.rejects(advanceResumeWindow(malformed, inputs.advance));
  }
});

test("the earlier reservation keeps its window version across generations", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    const inputs = windowInputs(pair);
    await advanceResumeWindow(pair.store, inputs.advance);
    const generation = pair.overdue.generation + 1;
    assert.equal(
      await admitResume(pair.store, {
        ...pair.latePeer,
        generation,
        disconnectedAt: 70_000,
        receivedAt: 70_100,
      }),
      true,
    );
    const peer = {
      reservationId: pair.overdue.reservationId,
      generation,
      disconnectedAt: 70_000,
    };
    const query = { ...inputs.read, disconnectedAt: 125_100, peer };
    const crossing = { ...pair.crossing, disconnectedAt: 125_100, receivedAt: 132_100, peer };
    assert.deepEqual(await readResumeWindow(pair.store, query), { receivedAt: null, version: 1 });
    const before = changes(pair.db);
    assert.equal(await admitResume(pair.store, { ...crossing, windowVersion: 0 }), false);
    await assert.rejects(advanceResumeWindow(pair.store, { ...inputs.advance, windowVersion: 1 }));
    assert.equal(changes(pair.db), before);
    assert.equal(await admitResume(pair.store, { ...crossing, windowVersion: 1 }), true);
    assert.deepEqual(await readResumeWindow(pair.store, query), {
      receivedAt: 132_100,
      version: 1,
    });
    assert.equal(
      await resolveDisconnect(pair.store, {
        ...pair.overdue,
        generation,
        disconnectedAt: 70_000,
        at: 132_100,
        decisive: { ...inputs.decision.decisive, disconnectedAt: 125_100 },
      }),
      "protected",
    );
  }
});

test("window CAS refuses invalid boundaries and unconfirmed or mismatched seats without writing", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    const inputs = windowInputs(pair);
    const before = changes(pair.db);
    for (const wrong of [
      { at: 60_099 },
      { at: 65_100 },
      { windowVersion: -1 },
      { playerId: "other" },
      { reservationId: "other" },
      { roomId: "other" },
      { peer: { ...inputs.advance.peer, reservationId: "other" } },
    ]) {
      await assert.rejects(advanceResumeWindow(pair.store, { ...inputs.advance, ...wrong }));
      assert.equal(changes(pair.db), before);
    }
    assert.equal(await admitResume(pair.store, { ...pair.latePeer, receivedAt: 59_000 }), true);
    const matched = changes(pair.db);
    await assert.rejects(advanceResumeWindow(pair.store, { ...inputs.advance, matchId: "other" }));
    await assert.rejects(readResumeWindow(pair.store, { ...inputs.read, matchId: "other" }));
    assert.equal(changes(pair.db), matched);
    pair.db
      .prepare("UPDATE seat_reservations SET confirmed = 0 WHERE reservation_id = ?")
      .run(pair.returning.reservationId);
    const unconfirmed = changes(pair.db);
    await assert.rejects(readResumeWindow(pair.store, inputs.read));
    await assert.rejects(advanceResumeWindow(pair.store, inputs.advance));
    assert.equal(changes(pair.db), unconfirmed);
  }
});

test("window read and advance each use one indexed statement", async () => {
  const pair = setupPair();
  using _close = pair.db;
  const inputs = windowInputs(pair);
  const plans: string[] = [];
  let calls = 0;
  const traced = {
    prepare(sql: string) {
      calls++;
      const statement = pair.store.prepare(sql);
      return {
        bind(...values: Parameters<ReturnType<typeof pair.store.prepare>["bind"]>) {
          plans.push(
            ...pair.db
              .prepare(`EXPLAIN QUERY PLAN ${sql}`)
              .all(...values)
              .map((item) => String(item.detail)),
          );
          return statement.bind(...values);
        },
      };
    },
  };
  const before = changes(pair.db);
  assert.deepEqual(await readResumeWindow(traced, inputs.read), { receivedAt: null, version: 0 });
  assert.equal(calls, 1);
  assert.equal(changes(pair.db), before);
  await advanceResumeWindow(traced, inputs.advance);
  assert.equal(calls, 2);
  assert.equal(changes(pair.db) - before, 1);
  assert.equal(
    plans.some((line) => /SCAN (r|peer|own|receipt|peer_state)\b/.test(line)),
    false,
    plans.join("\n"),
  );
});

test("the both-missing deadline fences late admissions without erasing ordinary protection", async () => {
  for (const seat of ["A", "B"] as const) {
    for (const prior of ["none", "earlier", "later", "both"] as const) {
      const pair = setupPair(seat);
      using _close = pair.db;
      if (prior === "earlier" || prior === "both")
        assert.equal(await admitResume(pair.store, { ...pair.latePeer, receivedAt: 59_000 }), true);
      if (prior === "later" || prior === "both")
        assert.equal(await admitResume(pair.store, pair.prior), true);
      assert.equal(await readDecisiveResume(pair.store, pair.query), null);
      const decision = {
        ...pair.overdue,
        disconnectedAt: 100,
        at: 65_100,
        bothMissing: {
          reservationId: pair.returning.reservationId,
          generation: pair.returning.generation,
          disconnectedAt: 55_100,
        },
      };
      assert.equal(
        await resolveDisconnect(pair.store, decision),
        prior === "earlier" || prior === "both" ? "protected" : "clear",
        `${seat} ${prior}`,
      );
      assert.equal(await readDecisiveResume(pair.store, pair.query), null);
      const before = changes(pair.db);
      for (const candidate of [pair.crossing, pair.prior, pair.latePeer]) {
        assert.equal(await admitResume(pair.store, candidate), false, `${seat} ${prior}`);
        assert.equal(changes(pair.db), before, `${seat} ${prior}`);
      }
      assert.equal(
        await resolveDisconnect(pair.store, decision),
        prior === "earlier" || prior === "both" ? "protected" : "clear",
      );
    }
  }
});

test("a fixed both-missing decision rejects later single-seat decisions for either seat", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    const decision = {
      ...pair.overdue,
      disconnectedAt: 100,
      at: 65_100,
      bothMissing: {
        reservationId: pair.returning.reservationId,
        generation: pair.returning.generation,
        disconnectedAt: 55_100,
      },
    };
    assert.equal(await resolveDisconnect(pair.store, decision), "clear");
    const before = changes(pair.db);
    await assert.rejects(
      resolveDisconnect(pair.store, {
        ...pair.overdue,
        disconnectedAt: 100,
        at: 60_100,
      }),
    );
    assert.equal(changes(pair.db), before);
    await assert.rejects(
      resolveDisconnect(pair.store, {
        ...pair.returning,
        disconnectedAt: 55_100,
        at: 115_100,
      }),
    );
    assert.equal(changes(pair.db), before);
    assert.equal(await resolveDisconnect(pair.store, decision), "clear");
  }
});

test("both-missing decisions preserve the first deadline and reject inconsistent inputs without writes", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    assert.equal(await admitResume(pair.store, { ...pair.latePeer, receivedAt: 59_000 }), true);
    assert.equal(await admitResume(pair.store, pair.prior), true);
    const decision = {
      ...pair.overdue,
      disconnectedAt: 100,
      at: 65_100,
      bothMissing: {
        reservationId: pair.returning.reservationId,
        generation: pair.returning.generation,
        disconnectedAt: 55_100,
      },
    };
    const before = changes(pair.db);
    for (const wrong of [
      { at: 65_099 },
      { at: 65_101 },
      { disconnectedAt: 101 },
      { generation: pair.overdue.generation - 1 },
      { playerId: "other" },
      { reservationId: "other" },
      { roomId: "other" },
      { matchId: "other" },
      { bothMissing: { ...decision.bothMissing, reservationId: "other" } },
      { bothMissing: { ...decision.bothMissing, generation: pair.returning.generation - 1 } },
      { bothMissing: { ...decision.bothMissing, disconnectedAt: 55_101 }, at: 65_101 },
      { bothMissing: { ...decision.bothMissing, disconnectedAt: 50_100 }, at: 60_100 },
    ]) {
      await assert.rejects(resolveDisconnect(pair.store, { ...decision, ...wrong }));
      assert.equal(changes(pair.db), before, `${seat} ${JSON.stringify(wrong)}`);
    }
    assert.equal(await resolveDisconnect(pair.store, decision), "protected");
    const fixed = pair.db
      .prepare("SELECT * FROM resume_receipts WHERE reservation_id = ?")
      .get(pair.overdue.reservationId);
    const after = changes(pair.db);
    for (const wrong of [
      { bothMissing: { ...decision.bothMissing, disconnectedAt: 55_101 }, at: 65_101 },
      { bothMissing: { ...decision.bothMissing, generation: pair.returning.generation + 1 } },
      { disconnectedAt: 101 },
    ]) {
      await assert.rejects(resolveDisconnect(pair.store, { ...decision, ...wrong }));
      assert.equal(changes(pair.db), after);
    }
    assert.deepEqual(
      pair.db
        .prepare("SELECT * FROM resume_receipts WHERE reservation_id = ?")
        .get(pair.overdue.reservationId),
      fixed,
    );
  }
});

test("an existing decisive admission always wins over the both-missing decision", async () => {
  for (const seat of ["A", "B"] as const) {
    for (const prior of ["none", "earlier", "later", "both"] as const) {
      const pair = setupPair(seat);
      using _close = pair.db;
      if (prior === "earlier" || prior === "both")
        assert.equal(await admitResume(pair.store, { ...pair.latePeer, receivedAt: 59_000 }), true);
      if (prior === "later" || prior === "both")
        assert.equal(await admitResume(pair.store, pair.prior), true);
      assert.equal(await admitResume(pair.store, pair.crossing), true);
      const before = changes(pair.db);
      await assert.rejects(
        resolveDisconnect(pair.store, {
          ...pair.overdue,
          disconnectedAt: 100,
          at: 65_100,
          bothMissing: {
            reservationId: pair.returning.reservationId,
            generation: pair.returning.generation,
            disconnectedAt: 55_100,
          },
        }),
      );
      assert.equal(changes(pair.db), before, `${seat} ${prior}`);
      assert.equal(await readDecisiveResume(pair.store, pair.query), 62_100);
      assert.equal(
        await resolveDisconnect(pair.store, {
          ...pair.overdue,
          disconnectedAt: 100,
          at: 62_100,
        }),
        prior === "earlier" || prior === "both" ? "protected" : "clear",
      );
    }
  }
});

test("a both-missing fence and a decisive admission serialize on independent connections", async () => {
  for (const seat of ["A", "B"] as const) {
    for (const first of ["decision", "crossing"] as const) {
      using dir = mkdtempDisposableSync(join(tmpdir(), "both-missing-race-"));
      const pair = setupPair(seat, new DatabaseSync(join(dir.path, "test.db")));
      using _close = pair.db;
      using other = new DatabaseSync(join(dir.path, "test.db"));
      const otherStore = sqlite(other);
      const delayed = delayFirst(pair.store);
      const decision = {
        ...pair.overdue,
        disconnectedAt: 100,
        at: 65_100,
        bothMissing: {
          reservationId: pair.returning.reservationId,
          generation: pair.returning.generation,
          disconnectedAt: 55_100,
        },
      };
      assert.equal(await readDecisiveResume(otherStore, pair.query), null);
      if (first === "decision") {
        const pending = admitResume(delayed.store, pair.crossing);
        await delayed.waiting;
        assert.equal(await resolveDisconnect(otherStore, decision), "clear");
        const before = changes(pair.db);
        delayed.release();
        assert.equal(await pending, false);
        assert.equal(changes(pair.db), before);
        assert.equal(await readDecisiveResume(otherStore, pair.query), null);
      } else {
        const pending = resolveDisconnect(delayed.store, decision);
        await delayed.waiting;
        assert.equal(await admitResume(otherStore, pair.crossing), true);
        const before = changes(pair.db);
        delayed.release();
        await assert.rejects(pending);
        assert.equal(changes(pair.db), before);
        assert.equal(await readDecisiveResume(otherStore, pair.query), 62_100);
        assert.equal(
          await resolveDisconnect(otherStore, { ...pair.overdue, disconnectedAt: 100, at: 62_100 }),
          "clear",
        );
      }
    }
  }
});

test("a both-missing fence survives response loss and a precommit failure leaves admissions open", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    const decision = {
      ...pair.overdue,
      disconnectedAt: 100,
      at: 65_100,
      bothMissing: {
        reservationId: pair.returning.reservationId,
        generation: pair.returning.generation,
        disconnectedAt: 55_100,
      },
    };
    pair.db.exec(`CREATE TRIGGER fail_both BEFORE INSERT ON resume_receipts
      WHEN NEW.both_generation IS NOT NULL BEGIN SELECT RAISE(ABORT, 'fence failed'); END`);
    const before = changes(pair.db);
    await assert.rejects(resolveDisconnect(pair.store, decision), /fence failed/);
    assert.equal(changes(pair.db), before);
    pair.db.exec("DROP TRIGGER fail_both");
    assert.equal(await admitResume(pair.store, pair.crossing), true);
    const admitted = changes(pair.db);
    await assert.rejects(resolveDisconnect(pair.store, decision));
    assert.equal(changes(pair.db), admitted);

    const lostPair = setupPair(seat);
    using _lostClose = lostPair.db;
    const lost = {
      prepare(sql: string) {
        const statement = lostPair.store.prepare(sql);
        return {
          bind(...values: Parameters<ReturnType<typeof lostPair.store.prepare>["bind"]>) {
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
    const after = changes(lostPair.db);
    assert.equal(await admitResume(lostPair.store, lostPair.crossing), false);
    assert.equal(changes(lostPair.db), after);
    assert.equal(await resolveDisconnect(lostPair.store, decision), "clear");
  }
});

test("both-missing decisions require both confirmed reservations and reject stale evidence", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    const decision = {
      ...pair.overdue,
      disconnectedAt: 100,
      at: 65_100,
      bothMissing: {
        reservationId: pair.returning.reservationId,
        generation: pair.returning.generation,
        disconnectedAt: 55_100,
      },
    };
    pair.db
      .prepare("UPDATE seat_reservations SET confirmed = 0 WHERE reservation_id = ?")
      .run(pair.returning.reservationId);
    let before = changes(pair.db);
    await assert.rejects(resolveDisconnect(pair.store, decision));
    assert.equal(changes(pair.db), before);
    pair.db
      .prepare("UPDATE seat_reservations SET confirmed = 1 WHERE reservation_id = ?")
      .run(pair.returning.reservationId);
    assert.equal(await admitResume(pair.store, { ...pair.prior, matchId: "old-match" }), true);
    before = changes(pair.db);
    await assert.rejects(resolveDisconnect(pair.store, decision));
    assert.equal(changes(pair.db), before);
    pair.db
      .prepare("DELETE FROM seat_reservations WHERE reservation_id = ?")
      .run(pair.returning.reservationId);
    before = changes(pair.db);
    await assert.rejects(resolveDisconnect(pair.store, decision));
    assert.equal(changes(pair.db), before);
  }
});

test("a both-missing fence stays scoped to its reservation and generations", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    const decision = {
      ...pair.overdue,
      disconnectedAt: 100,
      at: 65_100,
      bothMissing: {
        reservationId: pair.returning.reservationId,
        generation: pair.returning.generation,
        disconnectedAt: 55_100,
      },
    };
    assert.equal(await resolveDisconnect(pair.store, decision), "clear");
    for (const old of [pair.prior, pair.latePeer])
      assert.equal(await admitResume(pair.store, old), false);
    for (const candidate of [pair.prior, pair.latePeer])
      assert.equal(
        await admitResume(pair.store, {
          ...candidate,
          generation: candidate.generation + 1,
          disconnectedAt: 70_000,
          receivedAt: 70_100,
        }),
        true,
      );
    for (const old of [pair.prior, pair.latePeer])
      assert.equal(await admitResume(pair.store, old), false);
  }
});

test("losing the peer reservation cannot reopen a fixed both-missing decision", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    assert.equal(
      await resolveDisconnect(pair.store, {
        ...pair.overdue,
        disconnectedAt: 100,
        at: 65_100,
        bothMissing: {
          reservationId: pair.returning.reservationId,
          generation: pair.returning.generation,
          disconnectedAt: 55_100,
        },
      }),
      "clear",
    );
    pair.db
      .prepare("UPDATE seat_reservations SET confirmed = 0 WHERE reservation_id = ?")
      .run(pair.returning.reservationId);
    for (const released of [false, true]) {
      if (released)
        pair.db
          .prepare("DELETE FROM seat_reservations WHERE reservation_id = ?")
          .run(pair.returning.reservationId);
      const before = changes(pair.db);
      await assert.rejects(
        resolveDisconnect(pair.store, {
          ...pair.overdue,
          disconnectedAt: 100,
          at: 60_100,
        }),
      );
      assert.equal(await admitResume(pair.store, pair.latePeer), false);
      assert.equal(changes(pair.db), before);
    }

    const unconfirmed = setupPair(seat);
    using _otherClose = unconfirmed.db;
    assert.equal(
      await resolveDisconnect(unconfirmed.store, {
        ...unconfirmed.overdue,
        disconnectedAt: 100,
        at: 65_100,
        bothMissing: {
          reservationId: unconfirmed.returning.reservationId,
          generation: unconfirmed.returning.generation,
          disconnectedAt: 55_100,
        },
      }),
      "clear",
    );
    unconfirmed.db
      .prepare("UPDATE seat_reservations SET confirmed = 0 WHERE reservation_id = ?")
      .run(unconfirmed.overdue.reservationId);
    const before = changes(unconfirmed.db);
    await assert.rejects(
      resolveDisconnect(unconfirmed.store, {
        ...unconfirmed.returning,
        disconnectedAt: 55_100,
        at: 115_100,
      }),
    );
    assert.equal(await admitResume(unconfirmed.store, unconfirmed.prior), false);
    assert.equal(changes(unconfirmed.db), before);
  }
});

test("a replaced peer reservation does not inherit the old both-missing fence", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    assert.equal(
      await resolveDisconnect(pair.store, {
        ...pair.overdue,
        disconnectedAt: 100,
        at: 65_100,
        bothMissing: {
          reservationId: pair.returning.reservationId,
          generation: pair.returning.generation,
          disconnectedAt: 55_100,
        },
      }),
      "clear",
    );
    pair.db
      .prepare("DELETE FROM seat_reservations WHERE reservation_id = ?")
      .run(pair.returning.reservationId);
    pair.db
      .prepare(`INSERT INTO seat_reservations
      (player_id, reservation_id, room_id, seat, expires_at, confirmed, token_hash, code)
      VALUES (?, 'replacement', 'room', ?, 1, 1, ?, ?)`)
      .run(
        pair.returning.playerId,
        seat,
        seat === "A" ? new Uint8Array([4]) : null,
        seat === "A" ? "654321" : null,
      );
    assert.equal(
      await admitResume(pair.store, { ...pair.prior, reservationId: "replacement" }),
      true,
    );
  }
});

test("a both-missing decision uses one indexed statement and one row change", async () => {
  const pair = setupPair();
  using _close = pair.db;
  const plans: string[] = [];
  let calls = 0;
  const traced = {
    prepare(sql: string) {
      calls++;
      const statement = pair.store.prepare(sql);
      return {
        bind(...values: Parameters<ReturnType<typeof pair.store.prepare>["bind"]>) {
          plans.push(
            ...pair.db
              .prepare(`EXPLAIN QUERY PLAN ${sql}`)
              .all(...values)
              .map((item) => String(item.detail)),
          );
          return statement.bind(...values);
        },
      };
    },
  };
  const before = changes(pair.db);
  assert.equal(
    await resolveDisconnect(traced, {
      ...pair.overdue,
      disconnectedAt: 100,
      at: 65_100,
      bothMissing: {
        reservationId: pair.returning.reservationId,
        generation: pair.returning.generation,
        disconnectedAt: 55_100,
      },
    }),
    "clear",
  );
  assert.equal(calls, 1);
  assert.equal(changes(pair.db) - before, 1);
  assert.equal(
    plans.some((line) => /SCAN (r|peer|own|peer_state)\b/.test(line)),
    false,
    plans.join("\n"),
  );
});

test("a decisive returning admission prevents the overdue peer's later registration", async () => {
  const { db, store } = setup();
  using _close = db;
  db.exec(`
    UPDATE usage_guard SET checked_at = unixepoch(), status = 'ok';
    UPDATE usage_guard SET stopped = 0;
    INSERT INTO players (player_id, nickname, session_generation) VALUES ('opponent', 'a', 8);
    INSERT INTO sessions (session_id, player_id, generation, expires_at, token_hash)
      VALUES ('opponent-session', 'opponent', 8, 1000000, X'02');
    INSERT INTO seat_reservations (player_id, reservation_id, room_id, seat, expires_at, confirmed, token_hash, code)
      VALUES ('opponent', 'opponent-reservation', 'room', 'A', 1, 1, X'03', '123456');
  `);
  const returning = { ...admission, disconnectedAt: 55_100, receivedAt: 59_000 };
  assert.equal(await admitResume(store, returning), true);
  assert.equal(
    await admitResume(store, {
      ...returning,
      receivedAt: 62_100,
      peer: { generation: 5, disconnectedAt: 100 },
    }),
    true,
  );
  assert.equal(row(db)?.received_at, 59_000);
  assert.equal(
    await admitResume(store, {
      playerId: "opponent",
      reservationId: "opponent-reservation",
      roomId: "room",
      seat: "A",
      matchId: "match",
      generation: 5,
      sessionId: "opponent-session",
      sessionGeneration: 8,
      disconnectedAt: 100,
      receivedAt: 63_100,
    }),
    false,
  );
});

test("decisive evidence keeps its own first time through response loss and retries in either seat", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    assert.equal(await readDecisiveResume(pair.store, pair.query), null);
    assert.equal(await admitResume(pair.store, pair.prior), true);
    assert.equal(await readDecisiveResume(pair.store, pair.query), null);
    let calls = 0;
    const lost = {
      prepare(sql: string) {
        calls++;
        const statement = pair.store.prepare(sql);
        return {
          bind(...values: Parameters<ReturnType<typeof pair.store.prepare>["bind"]>) {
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
    await assert.rejects(admitResume(lost, pair.crossing), /response lost/);
    assert.equal(calls, 1);
    assert.equal(await readDecisiveResume(pair.store, pair.query), 62_100);
    assert.equal(await admitResume(pair.store, { ...pair.crossing, receivedAt: 63_100 }), true);
    assert.equal(await readDecisiveResume(pair.store, pair.query), 62_100);
    const saved = pair.db
      .prepare(
        "SELECT received_at, decisive_received_at FROM resume_receipts WHERE reservation_id = ?",
      )
      .get(pair.returning.reservationId);
    assert.equal(saved?.received_at, 59_000);
    assert.equal(saved?.decisive_received_at, 62_100);
    pair.db.prepare("DELETE FROM sessions WHERE session_id = ?").run(pair.returning.sessionId);
    assert.equal(await admitResume(pair.store, pair.crossing), false);
    assert.equal(await readDecisiveResume(pair.store, pair.query), 62_100);
    assert.equal(await admitResume(pair.store, pair.latePeer), false);
  }
});

test("a delayed earlier crossing keeps event time rather than SQL completion time", async () => {
  const pair = setupPair();
  using _close = pair.db;
  assert.equal(await admitResume(pair.store, { ...pair.crossing, receivedAt: 63_100 }), true);
  assert.equal(await readDecisiveResume(pair.store, pair.query), 63_100);
  assert.equal(await admitResume(pair.store, pair.crossing), true);
  assert.equal(await readDecisiveResume(pair.store, pair.query), 62_100);
  assert.equal(await admitResume(pair.store, { ...pair.crossing, receivedAt: 64_100 }), true);
  assert.equal(await readDecisiveResume(pair.store, pair.query), 62_100);
});

for (const seat of ["A", "B"] as const) {
  test(`decisive resolution holds when an earlier ${seat} crossing commits after the read`, async () => {
    using dir = mkdtempDisposableSync(join(tmpdir(), "decisive-cas-"));
    const pair = setupPair(seat, new DatabaseSync(join(dir.path, "test.db")));
    using _close = pair.db;
    using other = new DatabaseSync(join(dir.path, "test.db"));
    const otherStore = sqlite(other);
    const delayed = delayFirst(pair.store);
    const pending = admitResume(delayed.store, pair.crossing);
    await delayed.waiting;
    assert.equal(await admitResume(otherStore, { ...pair.latePeer, receivedAt: 62_500 }), true);
    assert.equal(await admitResume(otherStore, { ...pair.crossing, receivedAt: 63_100 }), true);
    assert.equal(await readDecisiveResume(otherStore, pair.query), 63_100);
    delayed.release();
    assert.equal(await pending, true);
    const before = changes(other);
    await assert.rejects(
      resolveDisconnect(otherStore, { ...pair.overdue, disconnectedAt: 100, at: 63_100 }),
    );
    assert.equal(changes(other), before);
    assert.equal(await readDecisiveResume(otherStore, pair.query), 62_100);
    assert.equal(
      await resolveDisconnect(otherStore, { ...pair.overdue, disconnectedAt: 100, at: 62_100 }),
      "clear",
    );
  });

  for (const loseResponse of [false, true]) {
    test(`decisive ${seat} resolution fences an earlier crossing after ${loseResponse ? "lost response" : "success"}`, async () => {
      using dir = mkdtempDisposableSync(join(tmpdir(), "decisive-freeze-"));
      const pair = setupPair(seat, new DatabaseSync(join(dir.path, "test.db")));
      using _close = pair.db;
      using other = new DatabaseSync(join(dir.path, "test.db"));
      const otherStore = sqlite(other);
      const delayed = delayFirst(pair.store);
      const pending = admitResume(delayed.store, pair.crossing);
      await delayed.waiting;
      assert.equal(await admitResume(otherStore, { ...pair.latePeer, receivedAt: 62_500 }), true);
      assert.equal(await admitResume(otherStore, { ...pair.crossing, receivedAt: 63_100 }), true);
      assert.equal(await readDecisiveResume(otherStore, pair.query), 63_100);
      const decision = { ...pair.overdue, disconnectedAt: 100, at: 63_100 };
      if (loseResponse) {
        const lost = {
          prepare(sql: string) {
            const statement = otherStore.prepare(sql);
            return {
              bind(...values: Parameters<ReturnType<typeof otherStore.prepare>["bind"]>) {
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
      } else {
        assert.equal(await resolveDisconnect(otherStore, decision), "protected");
      }
      const before = changes(pair.db);
      delayed.release();
      assert.equal(await pending, false);
      assert.equal(changes(pair.db), before);
      assert.equal(await readDecisiveResume(otherStore, pair.query), 63_100);
      assert.equal(await resolveDisconnect(otherStore, decision), "protected");
    });
  }
}

test("unmatched decisive time, match, generation or disconnect never writes a decision", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    assert.equal(await admitResume(pair.store, { ...pair.crossing, receivedAt: 63_100 }), true);
    const decision = { ...pair.overdue, disconnectedAt: 100, at: 63_100 };
    const before = changes(pair.db);
    for (const wrong of [
      { at: 62_100 },
      { matchId: "other" },
      { generation: pair.overdue.generation - 1 },
      { disconnectedAt: 101 },
    ]) {
      await assert.rejects(resolveDisconnect(pair.store, { ...decision, ...wrong }));
      assert.equal(changes(pair.db), before, `${seat} ${JSON.stringify(wrong)}`);
    }
    assert.equal(await readDecisiveResume(pair.store, pair.query), 63_100);
    assert.equal(await resolveDisconnect(pair.store, decision), "clear");
    const after = changes(pair.db);
    assert.equal(await admitResume(pair.store, pair.crossing), false);
    assert.equal(changes(pair.db), after);
    assert.equal(await readDecisiveResume(pair.store, pair.query), 63_100);
    assert.equal(await resolveDisconnect(pair.store, decision), "clear");
  }
});

test("a post-deadline decision holds if its decisive reservation disappears", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    assert.equal(await admitResume(pair.store, { ...pair.latePeer, receivedAt: 62_500 }), true);
    assert.equal(await admitResume(pair.store, { ...pair.crossing, receivedAt: 63_100 }), true);
    assert.equal(await readDecisiveResume(pair.store, pair.query), 63_100);
    pair.db
      .prepare("DELETE FROM seat_reservations WHERE reservation_id = ?")
      .run(pair.returning.reservationId);
    const before = changes(pair.db);
    await assert.rejects(
      resolveDisconnect(pair.store, { ...pair.overdue, disconnectedAt: 100, at: 63_100 }),
    );
    assert.equal(changes(pair.db), before);
  }
});

test("the exact deadline follows the committed decision or crossing order", async () => {
  for (const seat of ["A", "B"] as const) {
    const first = setupPair(seat);
    using _first = first.db;
    const decision = { ...first.overdue, disconnectedAt: 100, at: 60_100 };
    assert.equal(await resolveDisconnect(first.store, decision), "clear");
    const before = changes(first.db);
    assert.equal(await admitResume(first.store, { ...first.crossing, receivedAt: 60_100 }), false);
    assert.equal(changes(first.db), before);

    const second = setupPair(seat);
    using _second = second.db;
    assert.equal(await admitResume(second.store, { ...second.latePeer, receivedAt: 59_000 }), true);
    assert.equal(await admitResume(second.store, { ...second.crossing, receivedAt: 60_100 }), true);
    assert.equal(await readDecisiveResume(second.store, second.query), 60_100);
    assert.equal(
      await resolveDisconnect(second.store, { ...second.overdue, disconnectedAt: 100, at: 60_100 }),
      "protected",
    );
    const after = changes(second.db);
    assert.equal(
      await admitResume(second.store, { ...second.crossing, receivedAt: 60_100 }),
      false,
    );
    assert.equal(changes(second.db), after);
  }
});

test("a stale peer generation does not stop a new generation's own deadline", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    assert.equal(await admitResume(pair.store, { ...pair.crossing, receivedAt: 63_100 }), true);
    const generation = pair.overdue.generation + 1;
    assert.equal(
      await admitResume(pair.store, { ...pair.latePeer, generation, receivedAt: 59_000 }),
      true,
    );
    assert.equal(
      await resolveDisconnect(pair.store, {
        ...pair.overdue,
        generation,
        disconnectedAt: 100,
        at: 60_100,
      }),
      "protected",
    );
  }
});

test("a decision failure before commit leaves the crossing open for an earlier admission", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    assert.equal(await admitResume(pair.store, { ...pair.latePeer, receivedAt: 62_500 }), true);
    assert.equal(await admitResume(pair.store, { ...pair.crossing, receivedAt: 63_100 }), true);
    assert.equal(await readDecisiveResume(pair.store, pair.query), 63_100);
    pair.db.exec(`CREATE TRIGGER fail_decision BEFORE UPDATE ON resume_receipts
      WHEN OLD.reservation_id = '${pair.overdue.reservationId}'
      BEGIN SELECT RAISE(ABORT, 'decision failed'); END`);
    const before = changes(pair.db);
    const decision = { ...pair.overdue, disconnectedAt: 100, at: 63_100 };
    await assert.rejects(resolveDisconnect(pair.store, decision), /decision failed/);
    assert.equal(changes(pair.db), before);
    pair.db.exec("DROP TRIGGER fail_decision");
    assert.equal(await admitResume(pair.store, pair.crossing), true);
    assert.equal(await readDecisiveResume(pair.store, pair.query), 62_100);
    const after = changes(pair.db);
    await assert.rejects(resolveDisconnect(pair.store, decision));
    assert.equal(changes(pair.db), after);
    assert.equal(await resolveDisconnect(pair.store, { ...decision, at: 62_100 }), "clear");
  }
});

test("a resolved crossing also fences delayed ordinary admissions for the same episode", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    assert.equal(await admitResume(pair.store, { ...pair.latePeer, receivedAt: 62_500 }), true);
    assert.equal(await admitResume(pair.store, { ...pair.crossing, receivedAt: 63_100 }), true);
    assert.equal(await readDecisiveResume(pair.store, pair.query), 63_100);
    assert.equal(await admitResume(pair.store, pair.prior), true);
    assert.equal(
      await resolveDisconnect(pair.store, { ...pair.overdue, disconnectedAt: 100, at: 63_100 }),
      "protected",
    );
    const before = changes(pair.db);
    for (const candidate of [
      { ...pair.prior, receivedAt: 58_000 },
      { ...pair.prior, disconnectedAt: null, receivedAt: 55_100 },
    ]) {
      assert.equal(await admitResume(pair.store, candidate), false, `${seat}`);
      assert.equal(changes(pair.db), before);
    }
    assert.equal(await readDecisiveResume(pair.store, pair.query), 63_100);
    assert.equal(
      await admitResume(pair.store, {
        ...pair.prior,
        generation: pair.returning.generation + 1,
      }),
      true,
    );
  }
});

test("new crossings are open until separately resolved even after an earlier fence", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    assert.equal(await admitResume(pair.store, { ...pair.latePeer, receivedAt: 62_500 }), true);
    assert.equal(await admitResume(pair.store, { ...pair.crossing, receivedAt: 63_100 }), true);
    const decision = { ...pair.overdue, disconnectedAt: 100, at: 63_100 };
    assert.equal(await resolveDisconnect(pair.store, decision), "protected");
    assert.equal(await resolveDisconnect(pair.store, decision), "protected");
    assert.equal(await admitResume(pair.store, pair.crossing), false);

    for (const generation of [pair.returning.generation + 1, pair.returning.generation + 2]) {
      const crossing = { ...pair.crossing, generation };
      const query = { ...pair.query, generation };
      assert.equal(await admitResume(pair.store, { ...crossing, receivedAt: 63_100 }), true);
      const before = changes(pair.db);
      assert.equal(await readDecisiveResume(pair.store, query), 63_100);
      assert.equal(changes(pair.db), before);
      assert.equal(await admitResume(pair.store, crossing), true);
      assert.equal(await readDecisiveResume(pair.store, query), 62_100);
      assert.equal(await resolveDisconnect(pair.store, { ...decision, at: 62_100 }), "clear");
      assert.equal(await resolveDisconnect(pair.store, { ...decision, at: 62_100 }), "clear");
      const frozen = changes(pair.db);
      assert.equal(await admitResume(pair.store, { ...crossing, receivedAt: 62_000 }), false);
      assert.equal(changes(pair.db), frozen);
      assert.equal(await readDecisiveResume(pair.store, query), 62_100);
    }
  }
});

test("a new peer generation opens a new crossing without inheriting an old decision", async () => {
  for (const seat of ["A", "B"] as const) {
    const pair = setupPair(seat);
    using _close = pair.db;
    assert.equal(await admitResume(pair.store, { ...pair.latePeer, receivedAt: 62_500 }), true);
    assert.equal(await admitResume(pair.store, { ...pair.crossing, receivedAt: 63_100 }), true);
    const decision = { ...pair.overdue, disconnectedAt: 100, at: 63_100 };
    assert.equal(await resolveDisconnect(pair.store, decision), "protected");
    const generation = pair.overdue.generation + 1;
    assert.equal(
      await admitResume(pair.store, { ...pair.latePeer, generation, receivedAt: 62_500 }),
      true,
    );
    const peer = { ...pair.peer, generation };
    const crossing = { ...pair.crossing, peer };
    const query = { ...pair.query, peer };
    assert.equal(await admitResume(pair.store, { ...crossing, receivedAt: 63_100 }), true);
    assert.equal(await readDecisiveResume(pair.store, query), 63_100);
    assert.equal(await admitResume(pair.store, crossing), true);
    assert.equal(await readDecisiveResume(pair.store, query), 62_100);
    assert.equal(
      await resolveDisconnect(pair.store, { ...decision, generation, at: 62_100 }),
      "clear",
    );
    const before = changes(pair.db);
    assert.equal(await admitResume(pair.store, { ...crossing, receivedAt: 62_000 }), false);
    assert.equal(changes(pair.db), before);
  }
});

test("decisive evidence validates both current reservations, generations, cuts and match", async () => {
  const pair = setupPair();
  using _close = pair.db;
  assert.equal(await admitResume(pair.store, pair.crossing), true);
  for (const wrong of [
    { generation: pair.returning.generation - 1 },
    { generation: pair.returning.generation + 1 },
    { disconnectedAt: 55_101 },
    { peer: { ...pair.peer, generation: pair.peer.generation + 1 } },
    { peer: { ...pair.peer, disconnectedAt: 101 } },
  ])
    assert.equal(await readDecisiveResume(pair.store, { ...pair.query, ...wrong }), null);
  for (const wrong of [
    { playerId: "other" },
    { reservationId: "other" },
    { roomId: "other" },
    { seat: "A" as const },
    { matchId: "other" },
  ])
    await assert.rejects(readDecisiveResume(pair.store, { ...pair.query, ...wrong }));
  pair.db
    .prepare("UPDATE seat_reservations SET confirmed = 0 WHERE reservation_id = ?")
    .run(pair.overdue.reservationId);
  await assert.rejects(readDecisiveResume(pair.store, pair.query));
  pair.db
    .prepare("DELETE FROM seat_reservations WHERE reservation_id = ?")
    .run(pair.overdue.reservationId);
  await assert.rejects(readDecisiveResume(pair.store, pair.query));
  pair.db
    .exec(`INSERT INTO seat_reservations (player_id, reservation_id, room_id, seat, expires_at, confirmed, token_hash, code)
    VALUES ('a', 'new-opponent', 'room', 'A', 1, 1, X'04', '654321')`);
  assert.equal(await readDecisiveResume(pair.store, pair.query), null);
  assert.equal(
    await admitResume(pair.store, { ...pair.latePeer, reservationId: "new-opponent" }),
    true,
  );
  pair.db
    .prepare("DELETE FROM seat_reservations WHERE reservation_id = ?")
    .run(pair.returning.reservationId);
  assert.equal(
    pair.db
      .prepare("SELECT count(*) AS n FROM resume_receipts WHERE reservation_id = ?")
      .get(pair.returning.reservationId)?.n,
    0,
  );
  await assert.rejects(readDecisiveResume(pair.store, pair.query));
});

test("decisive admission requires a live session, confirmed peer and a valid crossing window", async () => {
  const pair = setupPair();
  using _close = pair.db;
  for (const wrong of [
    { sessionId: "invalid" },
    { sessionGeneration: 0 },
    { playerId: "invalid" },
    { reservationId: "invalid" },
    { roomId: "invalid" },
    { seat: "A" as const },
  ]) {
    assert.equal(await admitResume(pair.store, { ...pair.crossing, ...wrong }), false);
    assert.equal(await readDecisiveResume(pair.store, pair.query), null);
  }
  for (const wrong of [
    { disconnectedAt: null },
    { receivedAt: 60_099 },
    { receivedAt: 65_100 },
    { disconnectedAt: 60_100, receivedAt: 62_100 },
    { peer: { ...pair.peer, disconnectedAt: -1 } },
  ])
    await assert.rejects(admitResume(pair.store, { ...pair.crossing, ...wrong }));
  pair.db
    .prepare("UPDATE seat_reservations SET confirmed = 0 WHERE reservation_id = ?")
    .run(pair.overdue.reservationId);
  assert.equal(await admitResume(pair.store, pair.crossing), false);
  await assert.rejects(readDecisiveResume(pair.store, pair.query));
  pair.db
    .prepare("UPDATE seat_reservations SET confirmed = 1 WHERE reservation_id = ?")
    .run(pair.overdue.reservationId);
  assert.equal(await admitResume(pair.store, { ...pair.crossing, receivedAt: 65_099 }), true);
  assert.equal(await readDecisiveResume(pair.store, pair.query), 65_099);
});

test("the prior fence wins, while an earlier protected receipt survives the decisive event", async () => {
  const fenced = setupPair();
  using _fenced = fenced.db;
  const decision = { ...fenced.overdue, disconnectedAt: 100, at: 60_100 };
  assert.equal(await resolveDisconnect(fenced.store, decision), "clear");
  assert.equal(await admitResume(fenced.store, fenced.crossing), false);
  assert.equal(await readDecisiveResume(fenced.store, fenced.query), null);

  const protectedPair = setupPair();
  using _protected = protectedPair.db;
  assert.equal(
    await admitResume(protectedPair.store, { ...protectedPair.latePeer, receivedAt: 59_000 }),
    true,
  );
  assert.equal(await admitResume(protectedPair.store, protectedPair.crossing), true);
  assert.equal(
    await resolveDisconnect(protectedPair.store, {
      ...protectedPair.overdue,
      disconnectedAt: 100,
      at: 62_100,
    }),
    "protected",
  );
});

test("a decisive event survives failure before or after the peer decision commits", async () => {
  for (const afterCommit of [false, true]) {
    const pair = setupPair();
    using _close = pair.db;
    assert.equal(await admitResume(pair.store, pair.crossing), true);
    const failing = {
      prepare(sql: string) {
        const statement = pair.store.prepare(sql);
        return {
          bind(...values: Parameters<ReturnType<typeof pair.store.prepare>["bind"]>) {
            const bound = statement.bind(...values);
            return {
              async first<T>() {
                if (afterCommit) await bound.first<T>();
                throw Error("decision unavailable");
              },
            };
          },
        };
      },
    };
    const decision = { ...pair.overdue, disconnectedAt: 100, at: 62_100 };
    await assert.rejects(resolveDisconnect(failing, decision), /decision unavailable/);
    assert.equal(await readDecisiveResume(pair.store, pair.query), 62_100);
    assert.equal(await admitResume(pair.store, pair.latePeer), false);
    assert.equal(await resolveDisconnect(pair.store, decision), "clear");
    assert.equal(await readDecisiveResume(pair.store, pair.query), 62_100);
  }
});

test("a committed future peer receipt cannot protect against an earlier decisive event", async () => {
  const pair = setupPair();
  using _close = pair.db;
  assert.equal(await admitResume(pair.store, pair.latePeer), true);
  assert.equal(await admitResume(pair.store, pair.crossing), true);
  assert.equal(await readDecisiveResume(pair.store, pair.query), 62_100);
  assert.equal(
    await resolveDisconnect(pair.store, { ...pair.overdue, disconnectedAt: 100, at: 62_100 }),
    "clear",
  );
  assert.equal(await admitResume(pair.store, pair.latePeer), false);
});

test("out-of-order explicit admissions preserve earlier protection against a decisive event", async () => {
  for (const seat of ["A", "B"] as const) {
    for (const order of ["future-first", "earlier-first"] as const) {
      const pair = setupPair(seat);
      using _close = pair.db;
      const earlier = { ...pair.latePeer, receivedAt: 59_000 };
      const admissions =
        order === "future-first" ? [pair.latePeer, earlier] : [earlier, pair.latePeer];
      for (const admission of admissions)
        assert.equal(await admitResume(pair.store, admission), true);
      assert.equal(await admitResume(pair.store, pair.crossing), true);
      assert.equal(await readDecisiveResume(pair.store, pair.query), 62_100);
      const decision = { ...pair.overdue, disconnectedAt: 100, at: 62_100 };
      assert.equal(await resolveDisconnect(pair.store, decision), "protected", `${seat} ${order}`);
      assert.equal(await resolveDisconnect(pair.store, decision), "protected");
      assert.equal(await readDecisiveResume(pair.store, pair.query), 62_100);
      assert.equal(await admitResume(pair.store, pair.latePeer), false);
      const saved = pair.db
        .prepare(
          "SELECT disconnected_at, received_at FROM resume_receipts WHERE reservation_id = ?",
        )
        .get(pair.overdue.reservationId);
      assert.equal(saved?.disconnected_at, 100);
      assert.equal(saved?.received_at, 59_000);
    }
  }
});

test("new generations do not erase a decisive event or block unrelated peer generations", async () => {
  const pair = setupPair();
  using _close = pair.db;
  assert.equal(await admitResume(pair.store, pair.crossing), true);
  assert.equal(
    await admitResume(pair.store, {
      ...pair.crossing,
      peer: undefined,
      generation: pair.returning.generation + 1,
      disconnectedAt: 70_000,
      receivedAt: 70_100,
    }),
    true,
  );
  assert.equal(await readDecisiveResume(pair.store, pair.query), 62_100);
  assert.equal(
    await readDecisiveResume(pair.store, {
      ...pair.query,
      generation: pair.returning.generation + 1,
    }),
    null,
  );
  assert.equal(await admitResume(pair.store, pair.latePeer), false);
  assert.equal(
    await admitResume(pair.store, {
      ...pair.latePeer,
      generation: pair.overdue.generation + 1,
      disconnectedAt: 70_000,
      receivedAt: 70_100,
    }),
    true,
  );
  assert.equal(
    await readDecisiveResume(pair.store, {
      ...pair.query,
      peer: { ...pair.peer, generation: pair.peer.generation + 1 },
    }),
    null,
  );
});

test("separate connections serialize delayed admissions against crossings and decisions", async () => {
  for (const order of [
    "crossing-first",
    "future-peer-first",
    "fence-first",
    "new-generation-first",
  ] as const) {
    using dir = mkdtempDisposableSync(join(tmpdir(), "decisive-race-"));
    const path = join(dir.path, "test.db");
    const pair = setupPair("B", new DatabaseSync(path));
    using _close = pair.db;
    using other = new DatabaseSync(path);
    const otherStore = sqlite(other);
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const waiting = new Promise<void>((resolve) => (started = resolve));
    const delayed = {
      prepare(sql: string) {
        const statement = pair.store.prepare(sql);
        return {
          bind(...values: Parameters<ReturnType<typeof pair.store.prepare>["bind"]>) {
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
    if (order === "crossing-first") {
      const pending = admitResume(delayed, pair.latePeer);
      await waiting;
      assert.equal(await admitResume(otherStore, pair.crossing), true);
      release();
      assert.equal(await pending, false);
    } else {
      const pending = admitResume(delayed, pair.crossing);
      await waiting;
      if (order === "future-peer-first") {
        assert.equal(await admitResume(otherStore, pair.latePeer), true);
        release();
        assert.equal(await pending, true);
        assert.equal(
          await resolveDisconnect(otherStore, { ...pair.overdue, disconnectedAt: 100, at: 62_100 }),
          "clear",
        );
      } else if (order === "fence-first") {
        assert.equal(
          await resolveDisconnect(otherStore, { ...pair.overdue, disconnectedAt: 100, at: 60_100 }),
          "clear",
        );
        release();
        assert.equal(await pending, false);
        assert.equal(await readDecisiveResume(otherStore, pair.query), null);
      } else {
        assert.equal(
          await admitResume(otherStore, {
            ...pair.crossing,
            peer: undefined,
            generation: pair.returning.generation + 1,
          }),
          true,
        );
        release();
        assert.equal(await pending, false);
        assert.equal(await readDecisiveResume(otherStore, pair.query), null);
      }
    }
    if (order === "crossing-first" || order === "future-peer-first")
      assert.equal(await readDecisiveResume(otherStore, pair.query), 62_100);
  }
});

test("decisive reads do not write and indexed lookups bound the admission query", async () => {
  const pair = setupPair();
  using _close = pair.db;
  const plans: string[] = [];
  let calls = 0;
  const traced = {
    prepare(sql: string) {
      calls++;
      const statement = pair.store.prepare(sql);
      return {
        bind(...values: Parameters<ReturnType<typeof pair.store.prepare>["bind"]>) {
          plans.push(
            ...pair.db
              .prepare(`EXPLAIN QUERY PLAN ${sql}`)
              .all(...values)
              .map((item) => String(item.detail)),
          );
          return statement.bind(...values);
        },
      };
    },
  };
  const before = changes(pair.db);
  assert.equal(await admitResume(traced, pair.prior), true);
  assert.equal(calls, 1);
  assert.equal(changes(pair.db) - before, 1);
  assert.equal(
    plans.some((line) =>
      /SCAN (r|peer|other|evidence|peer_receipt|peer_state|current|locked_peer|lock_state|both_self|both_peer|both_owner|both_fence)\b/.test(
        line,
      ),
    ),
    false,
    plans.join("\n"),
  );
  assert.equal(await admitResume(pair.store, pair.crossing), true);
  const written = changes(pair.db);
  assert.equal(await readDecisiveResume(pair.store, pair.query), 62_100);
  assert.equal(await admitResume(pair.store, pair.latePeer), false);
  assert.equal(changes(pair.db), written);
  assert.equal(pair.db.prepare("SELECT count(*) AS n FROM resume_receipts").get()?.n, 1);
});

test("decisive resolution uses one indexed statement and one row change", async () => {
  const pair = setupPair();
  using _close = pair.db;
  assert.equal(await admitResume(pair.store, pair.crossing), true);
  const plans: string[] = [];
  let calls = 0;
  const traced = {
    prepare(sql: string) {
      calls++;
      const statement = pair.store.prepare(sql);
      return {
        bind(...values: Parameters<ReturnType<typeof pair.store.prepare>["bind"]>) {
          plans.push(
            ...pair.db
              .prepare(`EXPLAIN QUERY PLAN ${sql}`)
              .all(...values)
              .map((item) => String(item.detail)),
          );
          return statement.bind(...values);
        },
      };
    },
  };
  const before = changes(pair.db);
  assert.equal(
    await resolveDisconnect(traced, { ...pair.overdue, disconnectedAt: 100, at: 62_100 }),
    "clear",
  );
  assert.equal(calls, 1);
  assert.equal(changes(pair.db) - before, 1);
  assert.equal(
    plans.some((line) =>
      /SCAN (r|own|other|evidence|both_peer|both_owner|both_fence)\b/.test(line),
    ),
    false,
    plans.join("\n"),
  );
});

test("different matches, missing tables and malformed database results never invent decisive evidence", async () => {
  const pair = setupPair();
  using _close = pair.db;
  assert.equal(await admitResume(pair.store, { ...pair.latePeer, matchId: "other" }), true);
  assert.equal(await admitResume(pair.store, pair.crossing), false);
  assert.equal(await readDecisiveResume(pair.store, pair.query), null);
  const missing = { prepare: () => ({ bind: () => ({ first: async <T>() => null as T | null }) }) };
  const malformed = { prepare: () => ({ bind: () => ({ first: async <T>() => ({}) as T }) }) };
  await assert.rejects(readDecisiveResume(missing, pair.query));
  await assert.rejects(readDecisiveResume(malformed, pair.query));
  pair.db
    .prepare("DELETE FROM resume_receipts WHERE reservation_id = ?")
    .run(pair.overdue.reservationId);
  assert.equal(await admitResume(pair.store, pair.crossing), true);
  const corrupt = {
    prepare(sql: string) {
      const statement = pair.store.prepare(sql);
      return {
        bind(...values: Parameters<ReturnType<typeof pair.store.prepare>["bind"]>) {
          const bound = statement.bind(...values);
          return {
            async first<T>() {
              const result = await bound.first<Record<string, unknown>>();
              return { ...result, decisiveReceivedAt: 65_100 } as T;
            },
          };
        },
      };
    },
  };
  await assert.rejects(readDecisiveResume(corrupt, pair.query), /Invalid decisive receipt/);
  pair.db.exec("DROP TABLE beta_receipt_release");
  await assert.rejects(readDecisiveResume(pair.store, pair.query));
});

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

test("same-time implicit detection survives an earlier-committed explicit receipt", async () => {
  for (const seat of ["A", "B"] as const) {
    for (const order of ["explicit-first", "implicit-first"] as const) {
      const pair = setupPair(seat);
      using _close = pair.db;
      const explicit = pair.latePeer;
      const implicit = { ...pair.latePeer, disconnectedAt: null, receivedAt: 100 };
      const admissions = order === "explicit-first" ? [explicit, implicit] : [implicit, explicit];
      for (const candidate of admissions)
        assert.equal(await admitResume(pair.store, candidate), true);
      assert.equal(await admitResume(pair.store, pair.crossing), true);
      const decision = { ...pair.overdue, disconnectedAt: 100, at: 62_100 };
      assert.equal(await resolveDisconnect(pair.store, decision), "protected", `${seat} ${order}`);
      assert.equal(await resolveDisconnect(pair.store, decision), "protected");
      const saved = pair.db
        .prepare(
          "SELECT disconnected_at, received_at FROM resume_receipts WHERE reservation_id = ?",
        )
        .get(pair.overdue.reservationId);
      assert.equal(saved?.received_at, 100);
      assert.equal(saved?.disconnected_at, order === "explicit-first" ? 100 : null);
    }
  }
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
    [
      "reservation_id",
      "match_id",
      "generation",
      "disconnected_at",
      "received_at",
      "fence_epoch",
      "window_version",
      "decisive_generation",
      "decisive_disconnected_at",
      "decisive_received_at",
      "decisive_peer_reservation_id",
      "decisive_peer_generation",
      "decisive_peer_disconnected_at",
      "decisive_epoch",
      "both_generation",
      "both_disconnected_at",
      "both_peer_reservation_id",
      "both_peer_generation",
      "both_peer_disconnected_at",
    ],
  );
});
