import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { admitStart, reserveNextHand } from "./admission.ts";
import { finishMatch } from "./finished.ts";
import { authenticateGuest, createGuest } from "./guests.ts";
import { respondToRematch } from "./rematch.ts";
import { confirmSeat, createRoom, currentSeat, releaseSeat, reserveSeat } from "./seats.ts";
import { recordUsage, rollTrialBudget } from "./trial-budget.ts";

const migration = readFileSync("worker/accounts/beta-release.sql", "utf8");
const secondsPerDay = 86_400;
const resumeSql = `UPDATE usage_guard SET stopped = 0
  WHERE id = 1 AND status = 'ok' AND checked_at BETWEEN unixepoch() - 899 AND unixepoch()`;

function setup(retention = true) {
  const db = new DatabaseSync(":memory:");
  const clock = { now: 20_000 * secondsPerDay + 60 };
  db.function("unixepoch", () => BigInt(clock.now));
  db.function("unixepoch", (precision) => {
    assert.equal(precision, "subsec");
    return clock.now;
  });
  const script = readFileSync(".mise/tasks/db-local", "utf8");
  const migrations = [
    ...script.matchAll(/^cp (worker\/accounts\/[^ ]+\.sql) "\$migrations\/(\d{4})_[^"]+"$/gm),
  ].filter(([, , id]) => Number(id) <= 21);
  assert.deepEqual(
    migrations.map(([, , id]) => Number(id)),
    Array.from({ length: 21 }, (_, i) => i + 1),
  );
  for (const [, path] of migrations) db.exec(readFileSync(path, "utf8"));
  for (const name of ["trial-budget", "beta-capacity", "usage-guard"])
    db.exec(readFileSync(`worker/accounts/${name}.sql`, "utf8"));
  if (retention) db.exec(readFileSync("worker/accounts/guest-retention.sql", "utf8"));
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

function markerCount(db: DatabaseSync) {
  const table = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'beta_release'")
    .get();
  return table ? db.prepare("SELECT count(*) AS n FROM beta_release WHERE id = 1").get()?.n : 0;
}

function fresh(db: DatabaseSync, now: number) {
  db.prepare("UPDATE usage_guard SET checked_at = ?, status = 'ok'").run(now);
}

type Budget = {
  day: number;
  matches: number;
  tables: number;
  resources: {
    name: string;
    remaining: number;
    reserved: number;
    perMatch: number;
    perResume: number;
    perNextHand: number;
  }[];
};

function budget(db: DatabaseSync): Budget {
  return JSON.parse(db.prepare("SELECT budget FROM admission_capacity").get()!.budget as string);
}

function setBudget(db: DatabaseSync, value: unknown) {
  db.prepare("UPDATE admission_capacity SET budget = ?").run(JSON.stringify(value));
}

test("日替わり前の照会は900秒未満でも手動再開を拒否する", () => {
  const { db, clock } = setup();
  using _close = db;
  db.exec(migration);
  db.prepare("UPDATE usage_guard SET checked_at = ?, status = 'ok'").run(clock.now - 120);
  assert.throws(() => db.exec(resumeSql), /beta release.*resume/i);
  assert.equal(db.prepare("SELECT stopped FROM usage_guard").get()?.stopped, 1);
});

test("新設DBだけに識別行を作り、停止中も削除・置換できない", () => {
  const { db, clock } = setup();
  using _close = db;
  const last = "INSERT INTO beta_release (id) VALUES (1);";
  const index = migration.lastIndexOf(last);
  assert.ok(index > 0);
  assert.equal(migration.slice(index).trim(), last);
  db.exec(migration.slice(0, index));
  assert.equal(markerCount(db), 0);
  assert.equal(db.prepare("SELECT id FROM beta_release WHERE id = 1").get(), undefined);
  db.exec(migration.slice(index));
  assert.equal(markerCount(db), 1);
  assert.deepEqual({ ...db.prepare("SELECT id FROM beta_release WHERE id = 1").get() }, { id: 1 });
  assert.equal(db.prepare("SELECT stopped FROM usage_guard").get()?.stopped, 1);
  for (const statement of [
    "DELETE FROM beta_release",
    "UPDATE beta_release SET id = 2",
    "INSERT OR REPLACE INTO beta_release (id) VALUES (1)",
    "DELETE FROM usage_guard",
    "INSERT OR REPLACE INTO usage_guard (id, stopped) VALUES (1, 0)",
  ]) {
    assert.throws(() => db.exec(statement), /beta release|CHECK constraint failed/, statement);
    assert.equal(markerCount(db), 1, statement);
  }
  fresh(db, clock.now);
  db.exec(resumeSql);
  assert.equal(markerCount(db), 1);
  db.exec("UPDATE usage_guard SET stopped = 1");
  assert.equal(markerCount(db), 1);
});

test("移行途中の作成エラーではβの識別行を残さない", () => {
  const { db } = setup();
  using _close = db;
  db.exec("CREATE VIEW beta_resume_ready AS SELECT 1 AS id");
  assert.throws(() => db.exec(migration), /already exists/);
  assert.equal(markerCount(db), 0);
  assert.equal(db.prepare("SELECT stopped FROM usage_guard").get()?.stopped, 1);
});

test("移行の欠落と旧DBのデータ・初期値の変更は識別行を作らない", () => {
  const scenarios: [string, (db: DatabaseSync) => void][] = [
    ["guest index", (db) => db.exec("DROP INDEX guest_expiry")],
    [
      "empty guard trigger",
      (db) =>
        db.exec(`DROP TRIGGER usage_guard_guest;
        CREATE TRIGGER usage_guard_guest INSTEAD OF INSERT ON new_guests BEGIN SELECT 1; END`),
    ],
    [
      "empty retention trigger",
      (db) =>
        db.exec(`DROP TRIGGER touch_guest_on_release;
        CREATE TRIGGER touch_guest_on_release AFTER DELETE ON seat_reservations BEGIN SELECT 1; END`),
    ],
    [
      "wrong retention index",
      (db) => db.exec("DROP INDEX guest_expiry; CREATE INDEX guest_expiry ON players (nickname)"),
    ],
    [
      "wrong open view",
      (db) => db.exec("DROP VIEW usage_open; CREATE VIEW usage_open AS SELECT 1 AS id"),
    ],
    [
      "empty capacity trigger",
      (db) =>
        db.exec(`DROP TRIGGER beta_capacity_monotonic;
        CREATE TRIGGER beta_capacity_monotonic BEFORE UPDATE ON beta_capacity BEGIN SELECT 1; END`),
    ],
    ...["start_guest_retention", "stop_guest_retention", "touch_guest_on_release"].map(
      (name): [string, (db: DatabaseSync) => void] => [
        name,
        (db) => db.exec(`DROP TRIGGER ${name}`),
      ],
    ),
    ...[
      "trial_budget_not_null_insert",
      "trial_budget_not_null_update",
      "beta_capacity_no_delete",
      "beta_capacity_no_replace",
      "beta_capacity_monotonic",
      "beta_count_guest",
      "beta_count_room",
      "usage_guard_guest",
      "usage_guard_room",
      "usage_guard_start",
      "usage_guard_rematch",
      "count_admitted_start",
      "count_next_hand",
      "create_guest",
      "wait_rematch",
      "start_rematch",
    ].map((name): [string, (db: DatabaseSync) => void] => [
      name,
      (db) => db.exec(`DROP TRIGGER ${name}`),
    ]),
    ["guard started", (db) => db.exec("UPDATE usage_guard SET stopped = 0")],
    [
      "guard already checked",
      (db) => db.exec("UPDATE usage_guard SET checked_at = 1, status = 'ok'"),
    ],
    ["guard missing", (db) => db.exec("DELETE FROM usage_guard")],
    [
      "guest exists",
      (db) =>
        db.exec(`INSERT INTO players (player_id, nickname, session_generation)
        VALUES ('old', '雀', 1)`),
    ],
    [
      "orphan seat",
      (db) =>
        db.exec(`PRAGMA foreign_keys = OFF;
        INSERT INTO seat_reservations (player_id, reservation_id, room_id, seat, expires_at)
        VALUES ('old', 'seat', 'room', 'B', 1)`),
    ],
    ["old receipt", (db) => db.exec("INSERT INTO result_receipts VALUES ('old', X'01')")],
    ["used recovery cursor", (db) => db.exec("UPDATE recovery_cursor SET last_row = 1")],
    ["used count", (db) => db.exec("UPDATE beta_capacity SET guest_count = 1")],
    ["changed limit", (db) => db.exec("UPDATE beta_capacity SET guest_limit = 1")],
    [
      "changed budget",
      (db) => db.exec("UPDATE admission_capacity SET budget = json_set(budget, '$.matches', 9)"),
    ],
  ];
  for (const [name, damage] of scenarios) {
    const { db } = setup();
    try {
      damage(db);
      assert.throws(() => db.exec(migration), /CHECK constraint failed/, name);
      assert.equal(markerCount(db), 0, name);
    } finally {
      db.close();
    }
  }
  const old = setup(false);
  using _old = old.db;
  assert.throws(() => old.db.exec(migration));
  assert.equal(markerCount(old.db), 0);
});

test("移行中にUTC日が変わっても初期停止状態で導入でき、予算更新まで再開しない", async () => {
  const { db, clock } = setup();
  using _close = db;
  clock.now += secondsPerDay;
  db.exec(migration);
  fresh(db, clock.now);
  assert.throws(() => db.exec(resumeSql), /beta release.*resume/i);
  await rollTrialBudget(sqlite(db) as unknown as D1Database, clock.now * 1_000);
  db.exec(resumeSql);
  assert.equal(db.prepare("SELECT stopped FROM usage_guard").get()?.stopped, 0);
});

test("監視値は同じUTC日の正常値かつ899秒以内で、同時の偽装更新は拒否する", () => {
  const { db, clock } = setup();
  using _close = db;
  db.exec(migration);
  for (const [checked, status] of [
    [0, "ok"],
    [clock.now - 900, "ok"],
    [clock.now + 1, "ok"],
    [clock.now, "unknown"],
    [clock.now, "limit"],
  ] as const) {
    db.prepare("UPDATE usage_guard SET checked_at = ?, status = ?").run(checked, status);
    assert.throws(() => db.exec("UPDATE usage_guard SET stopped = 0"), /beta release.*resume/i);
    assert.equal(db.prepare("SELECT stopped FROM usage_guard").get()?.stopped, 1);
  }
  db.exec("UPDATE usage_guard SET status = 'unknown'");
  assert.throws(
    () => db.exec("UPDATE usage_guard SET checked_at = unixepoch(), status = 'ok', stopped = 0"),
    /beta release.*resume/i,
  );
  clock.now += 900;
  fresh(db, clock.now - 899);
  db.exec(resumeSql);
  assert.equal(db.prepare("SELECT stopped FROM usage_guard").get()?.stopped, 0);
});

test("不正・不足・緩和された予算や上限での再開を拒否する", () => {
  const badBudgets: [string, (value: Budget) => unknown][] = [
    ["old day", (b) => ({ ...b, day: b.day - 1 })],
    ["future day", (b) => ({ ...b, day: b.day + 1 })],
    ["matches zero", (b) => ({ ...b, matches: 0 })],
    ["matches over", (b) => ({ ...b, matches: 11 })],
    ["matches fractional", (b) => ({ ...b, matches: 1.5 })],
    ["tables zero", (b) => ({ ...b, tables: 0 })],
    ["tables over", (b) => ({ ...b, tables: 3 })],
    ["no resources", (b) => ({ ...b, resources: [] })],
    ["no d1", (b) => ({ ...b, resources: b.resources.slice(0, 1) })],
    ["duplicate name", (b) => ({ ...b, resources: [...b.resources, b.resources[0]] })],
    ["primitive resource", (b) => ({ ...b, resources: [...b.resources, "bad"] })],
    [
      "increased remaining",
      (b) => ({ ...b, resources: b.resources.map((r) => ({ ...r, remaining: 100_001 })) }),
    ],
    [
      "reduced reserve",
      (b) => ({ ...b, resources: b.resources.map((r) => ({ ...r, reserved: 79_999 })) }),
    ],
    [
      "reduced per-match",
      (b) => ({ ...b, resources: b.resources.map((r) => ({ ...r, perMatch: 999 })) }),
    ],
    [
      "reduced per-resume",
      (b) => ({ ...b, resources: b.resources.map((r) => ({ ...r, perResume: 99 })) }),
    ],
    [
      "reduced per-next-hand",
      (b) => ({ ...b, resources: b.resources.map((r) => ({ ...r, perNextHand: 99 })) }),
    ],
    [
      "missing per-next-hand",
      (b) => ({ ...b, resources: b.resources.map((r) => ({ ...r, perNextHand: undefined })) }),
    ],
    [
      "insufficient reserve",
      (b) => ({ ...b, resources: b.resources.map((r) => ({ ...r, remaining: 80_999 })) }),
    ],
    [
      "unsafe integer",
      (b) => ({
        ...b,
        resources: [
          ...b.resources,
          { ...b.resources[0], name: "other", remaining: Number.MAX_SAFE_INTEGER + 1 },
        ],
      }),
    ],
    [
      "resume exceeds reserve",
      (b) => ({ ...b, resources: b.resources.map((r) => ({ ...r, perResume: 80_001 })) }),
    ],
  ];
  for (const [name, change] of badBudgets) {
    const { db, clock } = setup();
    try {
      db.exec(migration);
      fresh(db, clock.now);
      setBudget(db, change(budget(db)));
      assert.throws(() => db.exec(resumeSql), /beta release.*resume/i, name);
      assert.equal(db.prepare("SELECT stopped FROM usage_guard").get()?.stopped, 1, name);
    } finally {
      db.close();
    }
  }
  for (const raw of [
    "{",
    "null",
    "[]",
    '{"day":20000,"day":20000,"matches":10,"tables":2,"resources":[]}',
  ]) {
    const { db, clock } = setup();
    try {
      db.exec(migration);
      fresh(db, clock.now);
      db.prepare("UPDATE admission_capacity SET budget = ?").run(raw);
      assert.throws(() => db.exec(resumeSql), /beta release.*resume/i, raw);
    } finally {
      db.close();
    }
  }
});

test("重複キーや未来の集計・行欠落は再開を拒否する", () => {
  const { db, clock } = setup();
  using _close = db;
  db.exec(migration);
  fresh(db, clock.now);
  const raw = db.prepare("SELECT budget FROM admission_capacity").get()!.budget as string;
  for (const bad of [
    raw.replace('"day":20000', '"day":20000,"\\u0064ay":20000'),
    raw.replace('"perMatch":1000', '"perMatch":1000,"perMatch":1'),
  ]) {
    db.prepare("UPDATE admission_capacity SET budget = ?").run(bad);
    assert.throws(() => db.exec(resumeSql), /beta release.*resume/i);
  }
  db.prepare("UPDATE admission_capacity SET budget = ?").run(raw);
  for (const column of ["day", "next_hand_day"]) {
    db.exec(`UPDATE admission_capacity SET ${column} = 20001`);
    assert.throws(() => db.exec(resumeSql), /beta release.*resume/i, column);
    db.exec(`UPDATE admission_capacity SET ${column} = 0`);
  }
  clock.now += secondsPerDay;
  db.exec("UPDATE beta_capacity SET day = 20001");
  clock.now -= secondsPerDay;
  fresh(db, clock.now);
  assert.throws(() => db.exec(resumeSql), /beta release.*resume/i);
  const missing = setup();
  using _missing = missing.db;
  missing.db.exec(migration);
  fresh(missing.db, missing.clock.now);
  missing.db.exec("DELETE FROM admission_capacity");
  assert.throws(() => missing.db.exec(resumeSql), /beta release.*resume/i);
});

test("安全側に厳しくした予算と追加資源で手動再開できる", () => {
  const { db, clock } = setup();
  using _close = db;
  db.exec(migration);
  fresh(db, clock.now);
  const initial = budget(db);
  setBudget(db, {
    ...initial,
    matches: 5,
    tables: 1,
    resources: [
      ...initial.resources.map((r) => ({ ...r, remaining: 99_000, reserved: 81_000 })),
      {
        name: "other",
        remaining: 1_000,
        reserved: 100,
        perMatch: 10,
        perResume: 1,
        perNextHand: 1,
      },
    ],
  });
  db.exec("UPDATE beta_capacity SET guest_limit = 20, room_limit = 40");
  db.exec(resumeSql);
  assert.equal(db.prepare("SELECT stopped FROM usage_guard").get()?.stopped, 0);
});

test("進行中もCronと停止は動き、既存卓の復帰・次局・精算を妨げない", async () => {
  const { db, clock } = setup();
  using _close = db;
  db.exec(migration);
  const store = sqlite(db);
  const usage = store as unknown as D1Database;
  const now = () => clock.now * 1_000;
  await recordUsage(usage, now(), "ok");
  assert.equal(db.prepare("SELECT stopped FROM usage_guard").get()?.stopped, 1);
  db.exec(resumeSql);
  const a = await createGuest(store, "東", now());
  const b = await createGuest(store, "西", now());
  const c = await createGuest(store, "南", now());
  const d = await createGuest(store, "北", now());
  const e = await createGuest(store, "中", now());
  assert.ok(a && b && c && d && e);
  const active = await createRoom(store, a.guest, now());
  const waiting = await createRoom(store, c.guest, now());
  assert.ok(active && waiting);
  assert.ok(await confirmSeat(store, active.reservation));
  assert.ok(await confirmSeat(store, waiting.reservation));
  const activeB = await reserveSeat(
    store,
    b.guest,
    active.reservation.roomId,
    { code: active.code },
    now(),
  );
  const waitingB = await reserveSeat(
    store,
    d.guest,
    waiting.reservation.roomId,
    { code: waiting.code },
    now(),
  );
  assert.ok(activeB && waitingB);
  assert.ok(await confirmSeat(store, activeB));
  assert.ok(await confirmSeat(store, waitingB));
  const activeArgs = [
    active.reservation.roomId,
    active.reservation.reservationId,
    activeB.reservationId,
  ] as const;
  const waitingArgs = [
    waiting.reservation.roomId,
    waiting.reservation.reservationId,
    waitingB.reservationId,
  ] as const;
  assert.ok(await admitStart(store, ...activeArgs, now()));
  db.exec("UPDATE usage_guard SET stopped = 1");
  await assert.rejects(createGuest(store, "雀", now()), /guest capacity reached/);
  assert.equal(await admitStart(store, ...waitingArgs, now()), false);
  assert.deepEqual(await authenticateGuest(store, b.cookie.split(";")[0], now()), b.guest);
  assert.ok(await currentSeat(store, b.guest.playerId));
  assert.ok(await admitStart(store, ...activeArgs, now()));
  await reserveNextHand(store, ...activeArgs, 1, now());
  assert.equal(db.prepare("SELECT next_hands FROM admission_capacity").get()?.next_hands, 1);
  const result = {
    kind: "settled" as const,
    loser: null,
    at: now(),
    points: { A: 100_000, B: 100_000 },
    wins: { A: 0, B: 0 },
    chombos: { A: 0, B: 0 },
    durationMs: 1,
  };
  await finishMatch(store, activeArgs[0], "match", { A: active.reservation, B: activeB }, result);
  await finishMatch(store, activeArgs[0], "match", { A: active.reservation, B: activeB }, result);
  assert.equal(db.prepare("SELECT count(*) AS n FROM result_receipts").get()?.n, 1);
  assert.equal(await currentSeat(store, b.guest.playerId), null);
  await assert.rejects(createRoom(store, e.guest, now()), /room capacity reached/);
  assert.equal(
    (await respondToRematch(store, a.guest, activeArgs[0], "accept", now()))?.status,
    "capacity",
  );
  await recordUsage(usage, now(), "ok");
  assert.equal(db.prepare("SELECT stopped FROM usage_guard").get()?.stopped, 1);
  db.exec(resumeSql);
  assert.ok(await createGuest(store, "雀", now()));
  const third = await createRoom(store, e.guest, now());
  assert.ok(third);
  assert.ok(await releaseSeat(store, third.reservation));
  assert.ok(await admitStart(store, ...waitingArgs, now()));
  assert.equal(
    (await respondToRematch(store, a.guest, activeArgs[0], "accept", now()))?.status,
    "waiting",
  );
  assert.equal(
    (await respondToRematch(store, b.guest, activeArgs[0], "accept", now()))?.status,
    "started",
  );
  await recordUsage(usage, now(), "limit");
  assert.equal(db.prepare("SELECT stopped FROM usage_guard").get()?.stopped, 1);
  await recordUsage(usage, now(), "ok");
  assert.equal(db.prepare("SELECT stopped FROM usage_guard").get()?.stopped, 1);
  assert.equal(markerCount(db), 1);
});

test("日替わり後の予算更新・監視更新は自動再開せず、異常な予算でも巡回を妨げない", async () => {
  const { db, clock } = setup();
  using _close = db;
  db.exec(migration);
  const store = sqlite(db) as unknown as D1Database;
  clock.now = 20_001 * secondsPerDay - 60;
  await recordUsage(store, clock.now * 1_000, "ok");
  db.exec(resumeSql);
  db.exec("UPDATE usage_guard SET stopped = 1");
  clock.now += 120;
  assert.throws(() => db.exec(resumeSql), /beta release.*resume/i);
  await rollTrialBudget(store, clock.now * 1_000);
  await recordUsage(store, clock.now * 1_000, "ok");
  assert.equal(db.prepare("SELECT stopped FROM usage_guard").get()?.stopped, 1);
  db.exec("UPDATE admission_capacity SET budget = json_set(budget, '$.matches', 0)");
  await recordUsage(store, clock.now * 1_000, "ok");
  await rollTrialBudget(store, clock.now * 1_000);
  assert.throws(() => db.exec(resumeSql), /beta release.*resume/i);
  db.exec("UPDATE admission_capacity SET budget = json_set(budget, '$.matches', 10)");
  db.exec(resumeSql);
  assert.equal(db.prepare("SELECT stopped FROM usage_guard").get()?.stopped, 0);
});

test("日替わり直後は当日の予算と監視値がそろうまでゲストも発行しない", async () => {
  const { db, clock } = setup();
  using _close = db;
  db.exec(migration);
  const store = sqlite(db);
  clock.now = 20_001 * secondsPerDay - 60;
  await recordUsage(store as unknown as D1Database, clock.now * 1_000, "ok");
  db.exec(resumeSql);
  clock.now += 120;
  assert.equal(budget(db).day, 20_000);
  assert.equal(db.prepare("SELECT count(*) AS n FROM usage_open").get()?.n, 1);
  const issue = () => createGuest(store, "雀", clock.now * 1_000);
  await assert.rejects(issue(), /guest capacity reached/);
  await rollTrialBudget(store as unknown as D1Database, clock.now * 1_000);
  await assert.rejects(issue(), /guest capacity reached/);
  await recordUsage(store as unknown as D1Database, clock.now * 1_000, "ok");
  assert.ok(await issue());
  assert.equal(db.prepare("SELECT guest_count FROM beta_capacity").get()?.guest_count, 1);
  assert.equal(db.prepare("SELECT stopped FROM usage_guard").get()?.stopped, 0);
  clock.now += secondsPerDay;
  await recordUsage(store as unknown as D1Database, clock.now * 1_000, "ok");
  await assert.rejects(issue(), /guest capacity reached/);
  await rollTrialBudget(store as unknown as D1Database, clock.now * 1_000);
  await assert.rejects(issue(), /guest capacity reached/);
});

test("当日のカウンター・復帰予備を含めて安全余裕を検査し、閾値ちょうどは許可する", () => {
  const { db, clock } = setup();
  using _close = db;
  db.exec(migration);
  fresh(db, clock.now);
  db.exec(`UPDATE admission_capacity
    SET day = 20000, starts = 9, next_hand_day = 20000, next_hands = 101`);
  assert.throws(() => db.exec(resumeSql), /beta release.*resume/i);
  db.exec("UPDATE admission_capacity SET next_hands = 100");
  db.exec(resumeSql);
  db.exec("UPDATE usage_guard SET stopped = 1");
  db.exec("UPDATE admission_capacity SET starts = 10, next_hands = 0");
  assert.throws(() => db.exec(resumeSql), /beta release.*resume/i);
  db.exec("UPDATE admission_capacity SET starts = 0");
  for (const sql of [
    "UPDATE beta_capacity SET guest_limit = 0",
    "UPDATE beta_capacity SET guest_limit = 50, room_limit = 0",
    "UPDATE beta_capacity SET room_limit = 100, guest_count = 50",
  ]) {
    db.exec(sql);
    assert.throws(() => db.exec(resumeSql), /beta release.*resume/i, sql);
  }
  const rooms = setup();
  using _rooms = rooms.db;
  rooms.db.exec(migration);
  fresh(rooms.db, rooms.clock.now);
  rooms.db.exec("UPDATE beta_capacity SET room_count = 100");
  assert.throws(() => rooms.db.exec(resumeSql), /beta release.*resume/i);
});
