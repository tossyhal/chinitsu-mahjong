import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { admitStart, reserveNextHand } from "./admission.ts";
import { finishMatch } from "./finished.ts";
import { authenticateGuest, createGuest } from "./guests.ts";
import { nextRecoveryBatch } from "./recovery.ts";
import { rematchPair, rematchState, respondToRematch } from "./rematch.ts";
import { confirmSeat, createRoom, currentSeat, releaseSeat, reserveSeat } from "./seats.ts";
import { rollTrialBudget } from "./trial-budget.ts";

const dayMs = 86_400_000;
const guardSql = readFileSync("worker/accounts/usage-guard.sql", "utf8");

function setup(applyGuard = true, path = ":memory:", mockClock = true) {
  const db = new DatabaseSync(path);
  const clock = { now: mockClock ? 20_000 * dayMs + 1_200_000 : Date.now() };
  if (mockClock) {
    db.function("unixepoch", () => BigInt(Math.floor(clock.now / 1_000)));
    db.function("unixepoch", (precision) => {
      assert.equal(precision, "subsec");
      return clock.now / 1_000;
    });
  }
  const script = readFileSync(".mise/tasks/db-local", "utf8");
  const migrations = [
    ...script.matchAll(/^cp (worker\/accounts\/[^ ]+\.sql) "\$migrations\/(\d{4})_[^"]+"$/gm),
  ].filter(([, , id]) => Number(id) <= 21);
  assert.deepEqual(
    migrations.map(([, , id]) => Number(id)),
    Array.from({ length: 21 }, (_, i) => i + 1),
  );
  for (const [, path] of migrations) db.exec(readFileSync(path, "utf8"));
  db.exec(readFileSync("worker/accounts/trial-budget.sql", "utf8"));
  db.exec(readFileSync("worker/accounts/beta-capacity.sql", "utf8"));
  if (applyGuard) db.exec(guardSql);
  return { db, clock };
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
            async all() {
              return { results: statement.all(...values) };
            },
          };
        },
      };
    },
  };
}

function open(db: DatabaseSync, now: number) {
  db.prepare("UPDATE usage_guard SET checked_at = ?, status = 'ok', stopped = 0").run(
    Math.floor(now / 1_000),
  );
}

function snapshot(db: DatabaseSync) {
  return Object.fromEntries(
    [
      "players",
      "sessions",
      "player_stats",
      "seat_reservations",
      "admission_capacity",
      "beta_capacity",
      "rematch_offers",
    ].map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]),
  );
}

async function finishedFixture() {
  const { db, clock } = setup();
  const store = sqlite(db);
  open(db, clock.now);
  const a = await createGuest(store, "東", clock.now);
  const b = await createGuest(store, "西", clock.now);
  assert.ok(a && b);
  const host = await createRoom(store, a.guest, clock.now);
  assert.ok(host && (await confirmSeat(store, host.reservation)));
  const visitor = await reserveSeat(
    store,
    b.guest,
    host.reservation.roomId,
    { code: host.code },
    clock.now,
  );
  assert.ok(visitor && (await confirmSeat(store, visitor)));
  const args = [
    host.reservation.roomId,
    host.reservation.reservationId,
    visitor.reservationId,
  ] as const;
  assert.ok(await admitStart(store, ...args, clock.now));
  await finishMatch(
    store,
    args[0],
    "match",
    { A: host.reservation, B: visitor },
    {
      kind: "settled",
      loser: null,
      at: clock.now,
      points: { A: 100_000, B: 100_000 },
      wins: { A: 0, B: 0 },
      chombos: { A: 0, B: 0 },
      durationMs: 1,
    },
  );
  return { db, clock, store, a, b, host, visitor, args };
}

test("監視が未初期化のとき新規ゲストを拒否する", async () => {
  const { db, clock } = setup();
  using _close = db;
  await assert.rejects(createGuest(sqlite(db), "雀", clock.now), /guest capacity reached/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM players").get()?.n, 0);
});

test("停止前の片方の同意を保持し、両同意は原子的に拒否して容量不足を返す", async () => {
  const { db, clock, store, a, b, args } = await finishedFixture();
  using _close = db;
  assert.equal(
    (await respondToRematch(store, a.guest, args[0], "accept", clock.now))?.status,
    "waiting",
  );
  db.exec("UPDATE usage_guard SET stopped = 1");
  const before = snapshot(db);
  assert.deepEqual(await respondToRematch(store, b.guest, args[0], "accept", clock.now), {
    status: "capacity",
  });
  assert.deepEqual(snapshot(db), before);
  assert.equal((await rematchState(store, a.guest, args[0]))?.status, "waiting");
  open(db, clock.now);
  const started = await respondToRematch(store, b.guest, args[0], "accept", clock.now);
  assert.equal(started?.status, "started");
  db.exec("UPDATE usage_guard SET stopped = 1");
  clock.now += dayMs;
  assert.deepEqual(await respondToRematch(store, a.guest, args[0], "accept", clock.now), started);
  const seat = await currentSeat(store, a.guest.playerId);
  assert.ok(seat);
  const restored = await rematchPair(store, seat);
  assert.equal(restored?.members.A.playerId, a.guest.playerId);
  assert.equal(restored?.members.B.playerId, b.guest.playerId);
});

test("監視値が古い・未来・不明・上限・欠落でも両同意を成立させない", async () => {
  for (const state of ["expired", "future", "unknown", "limit", "missing"]) {
    const { db, clock, store, a, b, args } = await finishedFixture();
    using _close = db;
    if (state === "missing") db.exec("DELETE FROM usage_guard");
    else if (state === "unknown" || state === "limit")
      db.prepare("UPDATE usage_guard SET status = ?").run(state);
    else
      db.prepare("UPDATE usage_guard SET checked_at = ?").run(
        Math.floor(clock.now / 1_000) + (state === "expired" ? -900 : 1),
      );
    const before = snapshot(db);
    assert.equal(
      (await respondToRematch(store, a.guest, args[0], "accept", clock.now))?.status,
      "capacity",
      state,
    );
    assert.equal(
      (await respondToRematch(store, b.guest, args[0], "accept", clock.now))?.status,
      "capacity",
      state,
    );
    assert.deepEqual(snapshot(db), before, state);
  }
});

test("移行と再適用は既存の予算・件数・席と監視値を保持する", async () => {
  const { db, clock } = setup(false);
  using _close = db;
  const store = sqlite(db);
  const guest = await createGuest(store, "東", clock.now);
  assert.ok(guest && (await createRoom(store, guest.guest, clock.now)));
  db.exec("UPDATE beta_capacity SET guest_limit = 7, room_limit = 4");
  const before = snapshot(db);
  db.exec(guardSql);
  assert.deepEqual(snapshot(db), before);
  assert.deepEqual(
    { ...db.prepare("SELECT * FROM usage_guard").get() },
    {
      id: 1,
      checked_at: 0,
      status: "unknown",
      stopped: 1,
    },
  );
  open(db, clock.now);
  const guard = { ...db.prepare("SELECT * FROM usage_guard").get() };
  db.exec(guardSql);
  assert.deepEqual({ ...db.prepare("SELECT * FROM usage_guard").get() }, guard);
  assert.deepEqual(snapshot(db), before);
  for (const sql of [
    "INSERT INTO usage_guard (id) VALUES (2)",
    "UPDATE usage_guard SET checked_at = -1",
    "UPDATE usage_guard SET checked_at = 0.5",
    "UPDATE usage_guard SET checked_at = NULL",
    "UPDATE usage_guard SET status = 'bad'",
    "UPDATE usage_guard SET stopped = 2",
  ])
    assert.throws(() => db.exec(sql), /constraint/i, sql);
  assert.deepEqual({ ...db.prepare("SELECT * FROM usage_guard").get() }, guard);
});

test("usage_open は経過899秒まで開き、900秒・未来・不明・停止・行欠落を閉じる", () => {
  const { db, clock } = setup();
  using _close = db;
  const now = Math.floor(clock.now / 1_000);
  const set = db.prepare("UPDATE usage_guard SET checked_at = ?, status = ?, stopped = ?");
  for (const [checked, status, stopped, expected] of [
    [now, "ok", 0, 1],
    [now - 899, "ok", 0, 1],
    [now - 900, "ok", 0, 0],
    [now + 1, "ok", 0, 0],
    [0, "ok", 0, 0],
    [now, "unknown", 0, 0],
    [now, "limit", 0, 0],
    [now, "ok", 1, 0],
  ] as const) {
    set.run(checked, status, stopped);
    assert.equal(db.prepare("SELECT count(*) AS n FROM usage_open").get()?.n, expected);
  }
  db.exec("DELETE FROM usage_guard");
  assert.equal(db.prepare("SELECT count(*) AS n FROM usage_open").get()?.n, 0);
});

test("監視停止・異常値は新規ゲストと待機室と通常開始を閉じ、全データを維持する", async () => {
  for (const state of ["unknown", "limit", "stopped", "expired", "future", "zero", "missing"]) {
    const { db, clock } = setup(false);
    using _close = db;
    const store = sqlite(db);
    const a = await createGuest(store, "東", clock.now);
    const b = await createGuest(store, "西", clock.now);
    const c = await createGuest(store, "北", clock.now);
    assert.ok(a && b && c);
    const room = await createRoom(store, a.guest, clock.now);
    assert.ok(room && (await confirmSeat(store, room.reservation)));
    const seat = await reserveSeat(
      store,
      b.guest,
      room.reservation.roomId,
      { code: room.code },
      clock.now,
    );
    assert.ok(seat && (await confirmSeat(store, seat)));
    db.exec(guardSql);
    open(db, clock.now);
    const now = Math.floor(clock.now / 1_000);
    if (state === "missing") db.exec("DELETE FROM usage_guard");
    else if (state === "unknown" || state === "limit")
      db.prepare("UPDATE usage_guard SET status = ?").run(state);
    else if (state === "stopped") db.exec("UPDATE usage_guard SET stopped = 1");
    else
      db.prepare("UPDATE usage_guard SET checked_at = ?").run(
        state === "expired" ? now - 900 : state === "future" ? now + 1 : 0,
      );
    const before = snapshot(db);
    for (const seated of [a, b])
      assert.equal(await createRoom(store, seated.guest, clock.now), null);
    await assert.rejects(createGuest(store, "雀", clock.now), /guest capacity reached/, state);
    await assert.rejects(createRoom(store, c.guest, clock.now), /room capacity reached/, state);
    assert.equal(
      await admitStart(
        store,
        room.reservation.roomId,
        room.reservation.reservationId,
        seat.reservationId,
        clock.now,
      ),
      false,
      state,
    );
    assert.deepEqual(snapshot(db), before, state);
  }
});

test("899秒以内なら新規ゲスト・待機室・通常開始が可能で900秒ちょうどで閉じる", async () => {
  const { db, clock } = setup();
  using _close = db;
  const store = sqlite(db);
  open(db, clock.now);
  clock.now += 899_000;
  const a = await createGuest(store, "東", clock.now);
  const b = await createGuest(store, "西", clock.now);
  assert.ok(a && b);
  const room = await createRoom(store, a.guest, clock.now);
  assert.ok(room && (await confirmSeat(store, room.reservation)));
  const seat = await reserveSeat(
    store,
    b.guest,
    room.reservation.roomId,
    { code: room.code },
    clock.now,
  );
  assert.ok(seat && (await confirmSeat(store, seat)));
  assert.equal(
    await admitStart(
      store,
      room.reservation.roomId,
      room.reservation.reservationId,
      seat.reservationId,
      clock.now,
    ),
    true,
  );
  clock.now += 1_000;
  const before = snapshot(db);
  await assert.rejects(createGuest(store, "雀", clock.now), /guest capacity reached/);
  assert.deepEqual(snapshot(db), before);
});

test("停止中は通常参加・本人認証・開始済み再送・次局・精算・退席・辞退を妨げない", async () => {
  const { db, clock } = setup();
  using _close = db;
  const store = sqlite(db);
  open(db, clock.now);
  const a = await createGuest(store, "東", clock.now);
  const b = await createGuest(store, "西", clock.now);
  const c = await createGuest(store, "南", clock.now);
  const d = await createGuest(store, "北", clock.now);
  assert.ok(a && b && c && d);
  const first = await createRoom(store, a.guest, clock.now);
  const waiting = await createRoom(store, c.guest, clock.now);
  assert.ok(first && waiting);
  assert.ok(await confirmSeat(store, first.reservation));
  assert.ok(await confirmSeat(store, waiting.reservation));
  const firstB = await reserveSeat(
    store,
    b.guest,
    first.reservation.roomId,
    { code: first.code },
    clock.now,
  );
  assert.ok(firstB && (await confirmSeat(store, firstB)));
  const args = [
    first.reservation.roomId,
    first.reservation.reservationId,
    firstB.reservationId,
  ] as const;
  assert.ok(await admitStart(store, ...args, clock.now));
  db.exec("UPDATE usage_guard SET stopped = 1");
  const beta = { ...db.prepare("SELECT * FROM beta_capacity").get() };
  assert.deepEqual(await authenticateGuest(store, b.cookie.split(";")[0], clock.now), b.guest);
  const waitingB = await reserveSeat(
    store,
    d.guest,
    waiting.reservation.roomId,
    { code: waiting.code },
    clock.now,
  );
  assert.ok(waitingB && (await confirmSeat(store, waitingB)));
  const recovery = {
    prepare(sql: string) {
      return store.prepare(sql).bind();
    },
    async batch<T>(statements: { all(): Promise<{ results: unknown[] }> }[]) {
      const result: { results: T[] }[] = [];
      for (const statement of statements)
        result.push({ results: (await statement.all()).results as T[] });
      return result;
    },
  };
  const recovered = await nextRecoveryBatch(recovery);
  assert.ok(recovered.some((seat) => seat.reservationId === first.reservation.reservationId));
  assert.ok(recovered.some((seat) => seat.reservationId === firstB.reservationId));
  assert.equal(
    await admitStart(
      store,
      waiting.reservation.roomId,
      waiting.reservation.reservationId,
      waitingB.reservationId,
      clock.now,
    ),
    false,
  );
  assert.ok(await releaseSeat(store, waitingB));
  assert.ok(await releaseSeat(store, waiting.reservation));
  assert.deepEqual(await currentSeat(store, b.guest.playerId), { ...firstB, confirmed: true });
  assert.ok(await admitStart(store, ...args, clock.now));
  await reserveNextHand(store, ...args, 1, clock.now);
  assert.equal(db.prepare("SELECT next_hands FROM admission_capacity").get()?.next_hands, 1);
  const result = {
    kind: "settled" as const,
    loser: null,
    at: clock.now,
    points: { A: 100_000, B: 100_000 },
    wins: { A: 0, B: 0 },
    chombos: { A: 0, B: 0 },
    durationMs: 1,
  };
  await finishMatch(store, args[0], "match", { A: first.reservation, B: firstB }, result);
  await finishMatch(store, args[0], "match", { A: first.reservation, B: firstB }, result);
  assert.equal(db.prepare("SELECT count(*) AS n FROM result_receipts").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM finished_notices").get()?.n, 2);
  assert.equal(await currentSeat(store, b.guest.playerId), null);
  assert.equal(
    (await respondToRematch(store, a.guest, args[0], "accept", clock.now))?.status,
    "capacity",
  );
  assert.equal(
    (await respondToRematch(store, b.guest, args[0], "decline", clock.now))?.status,
    "closed",
  );
  assert.deepEqual({ ...db.prepare("SELECT * FROM beta_capacity").get() }, beta);
});

test("UTC日替わりと予算更新でも停止と設定を保持し、再開後だけ新しい日を計上する", async () => {
  const { db, clock } = setup();
  using _close = db;
  const store = sqlite(db);
  open(db, clock.now);
  const host = await createGuest(store, "東", clock.now);
  assert.ok(host);
  db.exec("UPDATE beta_capacity SET guest_limit = 7, room_limit = 4");
  clock.now = 20_001 * dayMs - 1_000;
  open(db, clock.now);
  db.exec("UPDATE usage_guard SET stopped = 1");
  const before = { ...db.prepare("SELECT * FROM beta_capacity").get() };
  const guard = { ...db.prepare("SELECT * FROM usage_guard").get() };
  clock.now += 1_000;
  await rollTrialBudget(store as unknown as D1Database, clock.now);
  await assert.rejects(createGuest(store, "西", clock.now), /guest capacity reached/);
  await assert.rejects(createRoom(store, host.guest, clock.now), /room capacity reached/);
  assert.deepEqual({ ...db.prepare("SELECT * FROM beta_capacity").get() }, before);
  assert.deepEqual({ ...db.prepare("SELECT * FROM usage_guard").get() }, guard);
  db.exec("UPDATE usage_guard SET stopped = 0");
  assert.ok(await createGuest(store, "西", clock.now));
  assert.ok(await createRoom(store, host.guest, clock.now));
  assert.deepEqual(
    { ...db.prepare("SELECT * FROM beta_capacity").get() },
    {
      id: 1,
      day: 20_001,
      guest_count: 1,
      room_count: 1,
      guest_limit: 7,
      room_limit: 4,
    },
  );
});

function beforeWrite(store: ReturnType<typeof sqlite>, prefix: string, action: () => void) {
  let pending = true;
  return {
    prepare(sql: string) {
      const statement = store.prepare(sql);
      return {
        bind(...values: SQLInputValue[]) {
          const bound = statement.bind(...values);
          const intercept = () => {
            if (pending && sql.trimStart().startsWith(prefix)) {
              pending = false;
              action();
            }
          };
          return {
            ...bound,
            async run() {
              intercept();
              return bound.run();
            },
            async first<T>() {
              intercept();
              return bound.first<T>();
            },
          };
        },
      };
    },
  };
}

function rematchFault(
  store: ReturnType<typeof sqlite>,
  fault: (run: () => Promise<void>) => Promise<void>,
) {
  return {
    prepare(sql: string) {
      const statement = store.prepare(sql);
      return {
        bind(...values: SQLInputValue[]) {
          const bound = statement.bind(...values);
          return {
            ...bound,
            async run() {
              if (sql.trimStart().startsWith("INSERT INTO rematch_requests"))
                return fault(() => bound.run());
              return bound.run();
            },
          };
        },
      };
    },
  };
}

test("受付の事前照会後・書込み直前の停止も全経路で原子的に反映する", async () => {
  const { db, clock } = setup();
  using _close = db;
  const store = sqlite(db);
  open(db, clock.now);
  const a = await createGuest(store, "東", clock.now);
  const b = await createGuest(store, "西", clock.now);
  const c = await createGuest(store, "北", clock.now);
  assert.ok(a && b && c);
  const room = await createRoom(store, a.guest, clock.now);
  assert.ok(room && (await confirmSeat(store, room.reservation)));
  const seat = await reserveSeat(
    store,
    b.guest,
    room.reservation.roomId,
    { code: room.code },
    clock.now,
  );
  assert.ok(seat && (await confirmSeat(store, seat)));
  const stop = () => db.exec("UPDATE usage_guard SET stopped = 1");
  const before = snapshot(db);
  await assert.rejects(
    createGuest(beforeWrite(store, "INSERT INTO new_guests", stop), "雀", clock.now),
    /guest capacity reached/,
  );
  assert.deepEqual(snapshot(db), before);
  open(db, clock.now);
  await assert.rejects(
    createRoom(beforeWrite(store, "INSERT INTO seat_reservations", stop), c.guest, clock.now),
    /room capacity reached/,
  );
  assert.deepEqual(snapshot(db), before);
  open(db, clock.now);
  assert.equal(
    await admitStart(
      beforeWrite(store, "UPDATE seat_reservations SET start_day", stop),
      room.reservation.roomId,
      room.reservation.reservationId,
      seat.reservationId,
      clock.now,
    ),
    false,
  );
  assert.deepEqual(snapshot(db), before);

  const fixture = await finishedFixture();
  using _fixtureClose = fixture.db;
  const { db: other, store: otherStore, a: first, b: second, args, clock: otherClock } = fixture;
  assert.equal(
    (await respondToRematch(otherStore, first.guest, args[0], "accept", otherClock.now))?.status,
    "waiting",
  );
  const pending = snapshot(other);
  const racing = beforeWrite(otherStore, "INSERT INTO rematch_requests", () =>
    other.exec("UPDATE usage_guard SET stopped = 1"),
  );
  assert.equal(
    (await respondToRematch(racing, second.guest, args[0], "accept", otherClock.now))?.status,
    "capacity",
  );
  assert.deepEqual(snapshot(other), pending);
});

test("実時計の別接続が照会後に停止した場合も書込み時に拒否する", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "usage-guard-"));
  const path = join(dir.path, "accounts.sqlite");
  const { db, clock } = setup(true, path, false);
  using _close = db;
  using other = new DatabaseSync(path);
  const store = sqlite(db);
  db.exec("UPDATE usage_guard SET checked_at = unixepoch(), status = 'ok', stopped = 0");
  assert.equal(db.prepare("SELECT count(*) AS n FROM usage_open").get()?.n, 1);
  const host = await createGuest(store, "東", clock.now);
  assert.ok(host);
  const before = snapshot(db);
  const racing = beforeWrite(store, "INSERT INTO seat_reservations", () =>
    other.exec("UPDATE usage_guard SET stopped = 1"),
  );
  await assert.rejects(createRoom(racing, host.guest, clock.now), /room capacity reached/);
  assert.deepEqual(snapshot(db), before);
  assert.equal(db.prepare("SELECT count(*) AS n FROM usage_open").get()?.n, 0);
});

test("既存トリガーの実行順が逆でも旧Workerの直接書込みは全体を取り消す", async () => {
  for (const reverse of [false, true]) {
    const { db, clock, store, a, b, args } = await finishedFixture();
    using _close = db;
    assert.equal(
      (await respondToRematch(store, a.guest, args[0], "accept", clock.now))?.status,
      "waiting",
    );
    if (reverse) {
      for (const name of ["create_guest", "beta_count_guest", "start_rematch"]) {
        const row = db
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?")
          .get(name);
        assert.ok(typeof row?.sql === "string");
        db.exec(`DROP TRIGGER ${name}; ${row.sql}`);
      }
    }
    db.exec("UPDATE usage_guard SET stopped = 1");
    const before = snapshot(db);
    await assert.rejects(createGuest(store, "雀", clock.now), /guest capacity reached/);
    assert.throws(
      () =>
        db
          .prepare(`INSERT INTO rematch_requests VALUES
        (?, ?, 1, ?, ?, 'deathmatch', 'new-room', 'new-a', 'new-b', ?)`)
          .run(
            args[0],
            b.guest.sessionId,
            a.guest.playerId,
            b.guest.playerId,
            Math.floor(clock.now / dayMs),
          ),
      /rematch capacity reached/,
    );
    assert.deepEqual(snapshot(db), before, String(reverse));
  }
});

test("再戦の専用容量エラーだけを変換し、他の障害と応答消失を隠さない", async () => {
  const { db, clock, store, a, b, args } = await finishedFixture();
  using _close = db;
  assert.equal(
    (await respondToRematch(store, a.guest, args[0], "accept", clock.now))?.status,
    "waiting",
  );
  db.exec("UPDATE usage_guard SET stopped = 1");
  const pending = snapshot(db);
  for (const suffix of ["", " (extended: SQLITE_CONSTRAINT_TRIGGER)"]) {
    const d1Error = rematchFault(store, async () => {
      throw new Error(`D1_ERROR: rematch capacity reached: SQLITE_CONSTRAINT${suffix}`);
    });
    assert.equal(
      (await respondToRematch(d1Error, b.guest, args[0], "accept", clock.now))?.status,
      "capacity",
    );
  }
  for (const message of ["injected failure", "rematch capacity reached: storage unavailable"]) {
    const failure = new Error(message);
    const failed = rematchFault(store, async () => {
      throw failure;
    });
    await assert.rejects(
      respondToRematch(failed, b.guest, args[0], "accept", clock.now),
      (error) => error === failure,
    );
  }
  assert.deepEqual(snapshot(db), pending);
  open(db, clock.now);
  const lost = rematchFault(store, async (run) => {
    await run();
    throw new Error("response lost");
  });
  await assert.rejects(
    respondToRematch(lost, b.guest, args[0], "accept", clock.now),
    /response lost/,
  );
  const started = await rematchState(store, b.guest, args[0]);
  assert.equal(started?.status, "started");
  const committed = snapshot(db);
  db.exec("UPDATE usage_guard SET stopped = 1");
  assert.deepEqual(await respondToRematch(store, b.guest, args[0], "accept", clock.now), started);
  assert.deepEqual(await respondToRematch(store, a.guest, args[0], "decline", clock.now), started);
  assert.deepEqual(snapshot(db), committed);
});
