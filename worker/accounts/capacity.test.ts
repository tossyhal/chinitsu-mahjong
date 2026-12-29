import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { URL } from "node:url";
import * as admission from "./admission.ts";
import { createGuest } from "./guests.ts";
import { confirmSeat, createRoom, releaseSeat, reserveSeat } from "./seats.ts";

const now = 1_800_000_000_000;

function setup(path = ":memory:") {
  const db = new DatabaseSync(path);
  for (const name of ["results", "guests", "seats", "room-mode", "capacity"]) {
    db.exec(readFileSync(new URL(`./${name}.sql`, import.meta.url), "utf8"));
  }
  return db;
}

const day = Math.floor(now / 86_400_000);

function budget(overrides: Record<string, unknown> = {}) {
  return {
    day,
    matches: 5,
    tables: 5,
    resources: [{ remaining: 100, reserved: 10, perMatch: 10, perResume: 1 }],
    ...overrides,
  };
}

function setCapacity(db: DatabaseSync, value: unknown, counterDay = day, starts = 0) {
  db.prepare("UPDATE admission_capacity SET day = ?, starts = ?, budget = ? WHERE id = 1").run(
    counterDay,
    starts,
    value === null ? null : JSON.stringify(value),
  );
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
          };
        },
      };
    },
  };
}

async function pair(db: DatabaseSync) {
  const store = sqlite(db);
  const host = await createGuest(store, "東", now);
  const visitor = await createGuest(store, "西", now);
  assert.ok(host && visitor);
  const room = await createRoom(store, host.guest, now);
  assert.ok(room && (await confirmSeat(store, room.reservation)));
  const seat = await reserveSeat(
    store,
    visitor.guest,
    room.reservation.roomId,
    { code: room.code },
    now,
  );
  assert.ok(seat && (await confirmSeat(store, seat)));
  const args = [
    room.reservation.roomId,
    room.reservation.reservationId,
    seat.reservationId,
    now,
  ] as const;
  const start = () => admission.admitStart(store, ...args);
  return { host: host.guest, room, seat, args, start };
}

function intercept(
  db: DatabaseSync,
  matches: (sql: string) => boolean,
  before: () => void,
  loseReply = false,
) {
  let applied = false;
  return {
    prepare(sql: string) {
      return {
        bind(...values: SQLInputValue[]) {
          const statement = sqlite(db)
            .prepare(sql)
            .bind(...values);
          return {
            run: statement.run,
            async first<T>() {
              if (!applied && matches(sql)) {
                applied = true;
                before();
                const row = await statement.first<T>();
                if (loseReply) throw new Error("reply lost");
                return row;
              }
              return statement.first<T>();
            },
          };
        },
      };
    },
  };
}

test("T22 日次開始枠がないときは新しい卓を予約しない", async () => {
  using db = setup();
  const store = sqlite(db);
  const issued = await createGuest(store, "雀", now);
  assert.ok(issued);
  setCapacity(db, budget({ matches: 0 }));
  await assert.rejects(createRoom(store, issued.guest, now), admission.CapacityUnavailable);
  assert.equal(db.prepare("SELECT count(*) AS n FROM seat_reservations").get()?.n, 0);
});

test("T22 確定した両席の開始受付を同日一度だけ計上する", async () => {
  using db = setup();
  const { start } = await pair(db);
  assert.equal(await start(), true);
  assert.equal(await start(), true);
  assert.deepEqual(
    { ...db.prepare("SELECT day, starts FROM admission_capacity").get() },
    {
      day: Math.floor(now / 86_400_000),
      starts: 1,
    },
  );
});

test("T22 作成は開始を計上せず、待機・未確定・相手だけ残った卓も同時枠に数える", async () => {
  using db = setup();
  const store = sqlite(db);
  const waiting = await createGuest(store, "待", now);
  const newcomer = await createGuest(store, "新", now);
  assert.ok(waiting && newcomer);
  const pending = await createRoom(store, waiting.guest, now);
  assert.ok(pending);
  const other = await pair(db);
  assert.ok(await releaseSeat(store, other.room.reservation));
  setCapacity(db, budget({ tables: 2 }));
  await assert.rejects(createRoom(store, newcomer.guest, now), admission.CapacityUnavailable);
  assert.equal(db.prepare("SELECT starts FROM admission_capacity").get()?.starts, 0);
  assert.ok(await releaseSeat(store, other.seat));
  assert.ok(await createRoom(store, newcomer.guest, now));
  assert.equal(db.prepare("SELECT starts FROM admission_capacity").get()?.starts, 0);
});

test("T22 開始は自卓を二重計上せず、日初残量から予約と当日の開始数を引く", async () => {
  using db = setup();
  const { start } = await pair(db);
  const store = sqlite(db);
  const resource = { remaining: 20, reserved: 5, perMatch: 5, perResume: 1 };
  setCapacity(db, budget({ tables: 1, matches: 2, resources: [resource] }), day, 1);
  assert.ok(await start());
  assert.equal(db.prepare("SELECT starts FROM admission_capacity").get()?.starts, 2);
  assert.ok(await start());
  const newcomer = await createGuest(store, "新", now);
  assert.ok(newcomer);
  await assert.rejects(createRoom(store, newcomer.guest, now), admission.CapacityUnavailable);
  assert.equal(db.prepare("SELECT starts FROM admission_capacity").get()?.starts, 2);
});

test("T22 資源別の不足、日次枠、同時枠では作成と開始を安全側に拒否する", async () => {
  using db = setup();
  const { start } = await pair(db);
  const store = sqlite(db);
  const newcomer = await createGuest(store, "新", now);
  assert.ok(newcomer);
  const attempts = [
    budget({ matches: 0 }),
    budget({ tables: 0 }),
    budget({ resources: [{ remaining: 14, reserved: 5, perMatch: 10, perResume: 0 }] }),
    budget({
      resources: [
        { remaining: 100, reserved: 0, perMatch: 10, perResume: 0 },
        { remaining: 9, reserved: 0, perMatch: 10, perResume: 0 },
      ],
    }),
  ];
  for (const value of attempts) {
    setCapacity(db, value);
    await assert.rejects(createRoom(store, newcomer.guest, now), admission.CapacityUnavailable);
    assert.equal(await start(), false);
    assert.equal(db.prepare("SELECT starts FROM admission_capacity").get()?.starts, 0);
  }
});

test("T22 行欠落・不正な予算・日違い・過去日の要求はどちらも拒否する", async () => {
  using db = setup();
  const { start } = await pair(db);
  const store = sqlite(db);
  const newcomer = await createGuest(store, "新", now);
  assert.ok(newcomer);
  const invalid = [
    "{",
    JSON.stringify(budget({ day: day - 1 })),
    JSON.stringify(budget({ day: day + 1 })),
    JSON.stringify(budget({ matches: -1 })),
    JSON.stringify(budget({ tables: 1.5 })),
    JSON.stringify(budget({ matches: Number.MAX_SAFE_INTEGER + 1 })),
    JSON.stringify(budget({ resources: [] })),
    JSON.stringify(
      budget({ resources: [{ remaining: 20, reserved: 0, perMatch: 0, perResume: 0 }] }),
    ),
    JSON.stringify(
      budget({ resources: [{ remaining: 20, reserved: "0", perMatch: 1, perResume: 0 }] }),
    ),
    JSON.stringify(budget({ resources: [null] })),
    "null",
  ];
  for (const raw of invalid) {
    db.prepare("UPDATE admission_capacity SET day = ?, starts = 0, budget = ?").run(day, raw);
    await assert.rejects(createRoom(store, newcomer.guest, now), admission.CapacityUnavailable);
    assert.equal(await start(), false);
  }
  setCapacity(db, null, day + 1);
  await assert.rejects(createRoom(store, newcomer.guest, now), admission.CapacityUnavailable);
  assert.equal(await start(), false);
  db.exec("DELETE FROM admission_capacity");
  await assert.rejects(createRoom(store, newcomer.guest, now), admission.CapacityUnavailable);
  assert.equal(await start(), false);
  assert.equal(
    db.prepare("SELECT start_day FROM seat_reservations WHERE seat = 'B'").get()?.start_day,
    null,
  );
});

test("T22 開始は確定済みの同じ卓・指定されたA席とB席だけを受け付ける", async () => {
  using db = setup();
  const one = await pair(db);
  const other = await pair(db);
  const store = sqlite(db);
  const start = (roomId: string, host: string, visitor: string) =>
    admission.admitStart(store, roomId, host, visitor, now);
  assert.equal(
    await start(
      one.room.reservation.roomId,
      one.room.reservation.reservationId,
      other.seat.reservationId,
    ),
    false,
  );
  assert.equal(
    await start(
      one.room.reservation.roomId,
      one.seat.reservationId,
      one.room.reservation.reservationId,
    ),
    false,
  );
  assert.equal(
    await start("other", one.room.reservation.reservationId, one.seat.reservationId),
    false,
  );
  db.prepare("UPDATE seat_reservations SET confirmed = 0 WHERE reservation_id = ?").run(
    one.seat.reservationId,
  );
  assert.equal(
    await start(
      one.room.reservation.roomId,
      one.room.reservation.reservationId,
      one.seat.reservationId,
    ),
    false,
  );
  db.prepare("UPDATE seat_reservations SET confirmed = 1 WHERE reservation_id = ?").run(
    one.seat.reservationId,
  );
  db.prepare("UPDATE seat_reservations SET confirmed = 0 WHERE reservation_id = ?").run(
    one.room.reservation.reservationId,
  );
  assert.equal(
    await start(
      one.room.reservation.roomId,
      one.room.reservation.reservationId,
      one.seat.reservationId,
    ),
    false,
  );
  assert.equal(db.prepare("SELECT starts FROM admission_capacity").get()?.starts, 0);
});

test("T22 同じ席の応答消失後は上限到達後も重複せず、相手交代と翌日は別枠", async () => {
  using db = setup();
  const { room, seat, args } = await pair(db);
  const store = sqlite(db);
  setCapacity(db, budget({ matches: 1, tables: 1 }));
  const lost = intercept(
    db,
    (sql) => sql.startsWith("UPDATE seat_reservations SET start_day"),
    () => {},
    true,
  );
  await assert.rejects(admission.admitStart(lost, ...args), /reply lost/);
  assert.equal(db.prepare("SELECT starts FROM admission_capacity").get()?.starts, 1);
  assert.ok(await admission.admitStart(store, ...args));
  assert.equal(db.prepare("SELECT starts FROM admission_capacity").get()?.starts, 1);
  assert.ok(await releaseSeat(store, seat));
  const replacement = await createGuest(store, "南", now);
  assert.ok(replacement);
  const next = await reserveSeat(
    store,
    replacement.guest,
    room.reservation.roomId,
    { code: room.code },
    now,
  );
  assert.ok(next && (await confirmSeat(store, next)));
  assert.equal(
    await admission.admitStart(
      store,
      room.reservation.roomId,
      room.reservation.reservationId,
      next.reservationId,
      now,
    ),
    false,
  );
  setCapacity(db, budget({ matches: 2, tables: 1 }), day, 1);
  assert.ok(
    await admission.admitStart(
      store,
      room.reservation.roomId,
      room.reservation.reservationId,
      next.reservationId,
      now,
    ),
  );
  assert.equal(db.prepare("SELECT starts FROM admission_capacity").get()?.starts, 2);
  const tomorrow = (day + 1) * 86_400_000;
  setCapacity(db, budget({ day: day + 1, matches: 1, tables: 1 }), day, 2);
  assert.ok(
    await admission.admitStart(
      store,
      room.reservation.roomId,
      room.reservation.reservationId,
      next.reservationId,
      tomorrow,
    ),
  );
  assert.deepEqual(
    { ...db.prepare("SELECT day, starts FROM admission_capacity").get() },
    { day: day + 1, starts: 1 },
  );
  assert.equal(await admission.admitStart(store, ...args), false);
  assert.deepEqual(
    { ...db.prepare("SELECT day, starts FROM admission_capacity").get() },
    { day: day + 1, starts: 1 },
  );
});

test("T22 同じB席でも異なるA予約は別の開始として計上する", async () => {
  using db = setup();
  const { room, seat } = await pair(db);
  const store = sqlite(db);
  setCapacity(db, budget({ matches: 2, tables: 1 }));
  const oldHost = room.reservation.reservationId;
  assert.ok(
    await admission.admitStart(store, room.reservation.roomId, oldHost, seat.reservationId, now),
  );
  db.prepare(
    "UPDATE seat_reservations SET reservation_id = 'new-host' WHERE reservation_id = ?",
  ).run(oldHost);
  assert.ok(
    await admission.admitStart(store, room.reservation.roomId, "new-host", seat.reservationId, now),
  );
  assert.equal(
    await admission.admitStart(store, room.reservation.roomId, oldHost, seat.reservationId, now),
    false,
  );
  assert.equal(db.prepare("SELECT starts FROM admission_capacity").get()?.starts, 2);
});

test("T22 安全整数の境界まで正確に計上し、上限を超える開始と作成を拒否する", async () => {
  using db = setup();
  const { room, seat } = await pair(db);
  const store = sqlite(db);
  const max = Number.MAX_SAFE_INTEGER;
  const newcomer = await createGuest(store, "新", now);
  assert.ok(newcomer);
  setCapacity(
    db,
    budget({
      matches: max,
      tables: 1,
      resources: [{ remaining: max, reserved: 0, perMatch: 1, perResume: 0 }],
    }),
    day,
    max - 1,
  );
  assert.ok(
    await admission.admitStart(
      store,
      room.reservation.roomId,
      room.reservation.reservationId,
      seat.reservationId,
      now,
    ),
  );
  assert.equal(db.prepare("SELECT starts FROM admission_capacity").get()?.starts, max);
  setCapacity(db, null, day, max);
  await assert.rejects(createRoom(store, newcomer.guest, now), admission.CapacityUnavailable);
  assert.ok(await releaseSeat(store, seat));
  const replacement = await createGuest(store, "南", now);
  assert.ok(replacement);
  const next = await reserveSeat(
    store,
    replacement.guest,
    room.reservation.roomId,
    { code: room.code },
    now,
  );
  assert.ok(next && (await confirmSeat(store, next)));
  assert.equal(
    await admission.admitStart(
      store,
      room.reservation.roomId,
      room.reservation.reservationId,
      next.reservationId,
      now,
    ),
    false,
  );
  assert.equal(db.prepare("SELECT starts FROM admission_capacity").get()?.starts, max);
});

test("T22 移行0019は既存の席を維持し、NULL予算でも開始を計上する", async () => {
  using db = new DatabaseSync(":memory:");
  for (const name of ["results", "guests", "seats", "room-mode"]) {
    db.exec(readFileSync(new URL(`./${name}.sql`, import.meta.url), "utf8"));
  }
  db.exec(`INSERT INTO players VALUES ('host', '東', 1), ('visitor', '西', 1);
    INSERT INTO seat_reservations (player_id, reservation_id, room_id, seat, expires_at, confirmed, token_hash, code)
    VALUES ('host', 'a', 'room', 'A', 1, 1, x'01', '123456'),
           ('visitor', 'b', 'room', 'B', 1, 1, NULL, NULL)`);
  db.exec(readFileSync(new URL("./capacity.sql", import.meta.url), "utf8"));
  const seats = db.prepare("SELECT start_day, start_host FROM seat_reservations").all();
  assert.equal(seats.length, 2);
  assert.ok(seats.every((row) => row.start_day === null && row.start_host === null));
  assert.ok(await admission.admitStart(sqlite(db), "room", "a", "b", now));
  const tomorrow = (day + 1) * 86_400_000;
  assert.ok(await admission.admitStart(sqlite(db), "room", "a", "b", tomorrow));
  assert.deepEqual(
    { ...db.prepare("SELECT day, starts, budget FROM admission_capacity").get() },
    {
      day: day + 1,
      starts: 1,
      budget: null,
    },
  );
});

test("T22 開始記録と日次カウンターの不整合では再送も拒否する", async () => {
  using db = setup();
  const { start } = await pair(db);
  assert.ok(await start());
  setCapacity(db, null, day - 1, 0);
  assert.equal(await start(), false);
  setCapacity(db, null, day, 0);
  assert.equal(await start(), false);
});

test("T22 予算の読取後の変更と書込み障害は開始を部分的に計上しない", async () => {
  using db = setup();
  const { args } = await pair(db);
  const store = sqlite(db);
  setCapacity(db, budget());
  const changed = intercept(
    db,
    (sql) => sql.startsWith("UPDATE seat_reservations SET start_day"),
    () => {
      setCapacity(db, budget({ matches: 0 }));
    },
  );
  assert.equal(await admission.admitStart(changed, ...args), false);
  assert.equal(db.prepare("SELECT starts FROM admission_capacity").get()?.starts, 0);
  assert.equal(
    db.prepare("SELECT start_day FROM seat_reservations WHERE seat = 'B'").get()?.start_day,
    null,
  );
  setCapacity(db, budget());
  db.exec(
    "CREATE TRIGGER fail_count BEFORE UPDATE ON admission_capacity BEGIN SELECT RAISE(ABORT, 'count failed'); END",
  );
  await assert.rejects(admission.admitStart(store, ...args), /count failed/);
  assert.equal(db.prepare("SELECT starts FROM admission_capacity").get()?.starts, 0);
  assert.equal(
    db.prepare("SELECT start_day FROM seat_reservations WHERE seat = 'B'").get()?.start_day,
    null,
  );
  db.exec("DROP TRIGGER fail_count");
  assert.ok(await admission.admitStart(store, ...args));
});

test("T22 他卓の計上で資源枠が埋まった場合は書込み時に拒否する", async () => {
  using db = setup();
  const { room, seat } = await pair(db);
  const value = budget({
    resources: [{ remaining: 10, reserved: 0, perMatch: 10, perResume: 0 }],
  });
  setCapacity(db, value);
  const changed = intercept(
    db,
    (sql) => sql.startsWith("UPDATE seat_reservations SET start_day"),
    () => setCapacity(db, value, day, 1),
  );
  assert.equal(
    await admission.admitStart(
      changed,
      room.reservation.roomId,
      room.reservation.reservationId,
      seat.reservationId,
      now,
    ),
    false,
  );
  assert.equal(db.prepare("SELECT starts FROM admission_capacity").get()?.starts, 1);
  assert.equal(
    db.prepare("SELECT start_day FROM seat_reservations WHERE seat = 'B'").get()?.start_day,
    null,
  );
});

test("T22 作成中の予算変更は予約INSERTの条件で検出し、従来の本人競合はnull", async () => {
  using db = setup();
  const store = sqlite(db);
  const existing = await pair(db);
  const newcomer = await createGuest(store, "新", now);
  assert.ok(newcomer);
  setCapacity(db, budget());
  const changed = intercept(
    db,
    (sql) => sql.startsWith("INSERT INTO seat_reservations"),
    () => {
      setCapacity(db, budget({ matches: 0 }));
    },
  );
  await assert.rejects(createRoom(changed, newcomer.guest, now), admission.CapacityUnavailable);
  assert.equal(db.prepare("SELECT count(*) n FROM seat_reservations").get()?.n, 2);
  assert.equal(await createRoom(store, existing.host, now), null);
});

test("T22 別卓の増加後も残枠があれば作成し、無制限時も拒否しない", async () => {
  for (const limited of [false, true]) {
    using db = setup();
    const existing = await pair(db);
    const store = sqlite(db);
    const injected = await createGuest(store, "割込", now);
    const newcomer = await createGuest(store, "新", now);
    assert.ok(injected && newcomer);
    setCapacity(db, limited ? budget({ tables: 3 }) : null);
    const code = existing.room.code === "000000" ? "000001" : "000000";
    const changed = intercept(
      db,
      (sql) => sql.startsWith("INSERT INTO seat_reservations"),
      () => {
        db.prepare(`INSERT INTO seat_reservations
        (player_id, reservation_id, room_id, seat, expires_at, token_hash, code)
        VALUES (?, 'injected', 'injected-room', 'A', ?, x'ff', ?)`).run(
          injected.guest.playerId,
          now + 1000,
          code,
        );
      },
    );
    assert.ok(await createRoom(changed, newcomer.guest, now));
    assert.equal(db.prepare("SELECT count(DISTINCT room_id) n FROM seat_reservations").get()?.n, 3);
  }
});

test("T22 同じ両席からの並行再送は一度だけ計上する", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "capacity-retry-"));
  const path = join(dir.path, "accounts.sqlite");
  using db = setup(path);
  using other = new DatabaseSync(path);
  const { args } = await pair(db);
  setCapacity(db, budget({ matches: 1, tables: 1 }));
  assert.deepEqual(
    await Promise.all([
      admission.admitStart(sqlite(db), ...args),
      admission.admitStart(sqlite(other), ...args),
    ]),
    [true, true],
  );
  assert.equal(db.prepare("SELECT starts FROM admission_capacity").get()?.starts, 1);
});

test("T22 残り2枠なら別卓からの同時開始を両方受け付ける", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "capacity-two-"));
  const path = join(dir.path, "accounts.sqlite");
  using db = setup(path);
  using other = new DatabaseSync(path);
  const first = await pair(db);
  const second = await pair(db);
  setCapacity(db, budget({ matches: 2, tables: 2 }));
  const result = await Promise.all([
    admission.admitStart(sqlite(db), ...first.args),
    admission.admitStart(sqlite(other), ...second.args),
  ]);
  assert.deepEqual(result, [true, true]);
  assert.equal(db.prepare("SELECT starts FROM admission_capacity").get()?.starts, 2);
});

test("T22 2接続の同時作成と異なる卓の同時開始は最後の枠を共有する", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "capacity-"));
  const path = join(dir.path, "accounts.sqlite");
  using db = setup(path);
  using other = new DatabaseSync(path);
  const left = sqlite(db);
  const right = sqlite(other);
  const host = await createGuest(left, "東", now);
  const rival = await createGuest(left, "西", now);
  assert.ok(host && rival);
  setCapacity(db, budget({ tables: 1 }));
  const creations = await Promise.allSettled([
    createRoom(left, host.guest, now),
    createRoom(right, rival.guest, now),
  ]);
  assert.equal(
    creations.filter((result) => result.status === "fulfilled" && result.value).length,
    1,
  );
  assert.equal(
    creations.filter(
      (result) =>
        result.status === "rejected" && result.reason instanceof admission.CapacityUnavailable,
    ).length,
    1,
  );
  assert.equal(db.prepare("SELECT count(*) n FROM seat_reservations").get()?.n, 1);
  db.exec("DELETE FROM seat_reservations");
  setCapacity(db, null);
  const first = await pair(db);
  const second = await pair(db);
  setCapacity(db, budget({ matches: 1, tables: 2 }));
  const result = await Promise.all([
    admission.admitStart(left, ...first.args),
    admission.admitStart(right, ...second.args),
  ]);
  assert.equal(result.filter(Boolean).length, 1);
  assert.equal(db.prepare("SELECT starts FROM admission_capacity").get()?.starts, 1);
  assert.equal(
    db.prepare("SELECT count(*) n FROM seat_reservations WHERE start_day IS NOT NULL").get()?.n,
    1,
  );
});
