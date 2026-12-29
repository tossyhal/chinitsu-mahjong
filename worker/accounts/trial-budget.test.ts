import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { URL } from "node:url";
import { admitStart, CapacityUnavailable, createCapacity, reserveNextHand } from "./admission.ts";
import { createGuest } from "./guests.ts";
import { confirmSeat, createRoom, releaseSeat, reserveSeat } from "./seats.ts";
import { recordUsage, rollTrialBudget } from "./trial-budget.ts";

const dayMs = 86_400_000;
const migrations = [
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
  "deletion",
  "pending-deletion",
  "retention",
  "capacity",
  "next-hand",
  "rematch",
];
const trialSql = readFileSync(new URL("./trial-budget.sql", import.meta.url), "utf8");

function setup(path = ":memory:") {
  const db = new DatabaseSync(path);
  for (const name of migrations) {
    db.exec(readFileSync(new URL(`./${name}.sql`, import.meta.url), "utf8"));
  }
  return db;
}

function sqlite(db: DatabaseSync): D1Database {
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
  } as unknown as D1Database;
}

function capacity(db: DatabaseSync) {
  return { ...db.prepare("SELECT * FROM admission_capacity WHERE id = 1").get()! };
}

function budget(db: DatabaseSync) {
  return JSON.parse(capacity(db).budget as string);
}

function setBudget(db: DatabaseSync, value: unknown) {
  db.prepare("UPDATE admission_capacity SET budget = ? WHERE id = 1").run(JSON.stringify(value));
}

async function pair(db: DatabaseSync, now: number) {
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
  ] as const;
  return { room, seat, args };
}

test("監視の正常値は有効な受付だけを延長し、警告・取得不能・手動停止・失効は解除しない", async () => {
  using db = setup();
  db.exec(trialSql);
  db.exec(readFileSync(new URL("./beta-capacity.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("./usage-guard.sql", import.meta.url), "utf8"));
  const store = sqlite(db);
  let now = Math.floor(Date.now() / dayMs) * 86400 + 86100;
  db.function("unixepoch", () => now);
  const open = () => !!db.prepare("SELECT 1 FROM usage_open").get();
  const resume = () => db.exec("UPDATE usage_guard SET stopped = 0 WHERE id = 1");
  const check = (status: "ok" | "limit" | "unknown", at = now) =>
    recordUsage(store, at * 1000, status);
  await check("ok");
  assert.equal(open(), false);
  resume();
  assert.equal(open(), true);
  now += 899;
  await check("ok");
  await rollTrialBudget(store, now * 1000);
  now += 1;
  assert.equal(open(), true);
  for (const status of ["limit", "unknown"] as const) {
    await check(status);
    assert.equal(open(), false);
    now += 300;
    await check("ok");
    assert.equal(open(), false);
    resume();
    assert.equal(open(), true);
  }
  await check("limit", now - 1);
  assert.equal(open(), false);
  await check("ok");
  assert.equal(open(), false);
  resume();
  db.exec("UPDATE usage_guard SET stopped = 1 WHERE id = 1");
  now += 1;
  await check("ok");
  assert.equal(open(), false);
  resume();
  await check("ok", now - 300);
  now += 899;
  assert.equal(open(), true);
  now += 1;
  assert.equal(open(), false);
  await check("ok");
  assert.equal(open(), false);
  await assert.rejects(check("ok", NaN), RangeError);
});

test("試遊DBの移行は未設定の予算に日次・同時卓・2資源の上限を設定する", () => {
  using db = setup();
  assert.equal(db.prepare("SELECT budget FROM admission_capacity").get()?.budget, null);
  const before = Math.floor(Date.now() / dayMs);
  db.exec(trialSql);
  const after = Math.floor(Date.now() / dayMs);
  const { budget } = db.prepare("SELECT budget FROM admission_capacity").get()!;
  assert.equal(typeof budget, "string");
  const value = JSON.parse(budget as string);
  assert.ok(value.day >= before && value.day <= after);
  assert.deepEqual(value, {
    day: value.day,
    matches: 10,
    tables: 2,
    resources: [
      {
        name: "do_writes",
        remaining: 100_000,
        reserved: 80_000,
        perMatch: 1_000,
        perResume: 100,
        perNextHand: 100,
      },
      {
        name: "d1_writes",
        remaining: 100_000,
        reserved: 80_000,
        perMatch: 1_000,
        perResume: 100,
        perNextHand: 100,
      },
    ],
  });
});

test("日替わりは日付だけを進めて予算と開始・次局カウンターを維持する", async () => {
  using db = setup();
  db.exec(trialSql);
  const day = Math.floor(Date.now() / dayMs);
  const value = { ...budget(db), day: day - 1, matches: 0, note: "stop" };
  db.prepare(
    "UPDATE admission_capacity SET day = ?, starts = 3, next_hand_day = ?, next_hands = 4, budget = ?",
  ).run(day - 1, day - 1, JSON.stringify(value));
  await rollTrialBudget(sqlite(db), day * dayMs);
  const row = db.prepare("SELECT * FROM admission_capacity").get()!;
  assert.deepEqual(
    { ...row, budget: JSON.parse(row.budget as string) },
    {
      id: 1,
      day: day - 1,
      starts: 3,
      budget: { ...value, day },
      next_hand_day: day - 1,
      next_hands: 4,
    },
  );
});

test("再適用は停止済み予算を変更せず、NULLへの更新・挿入・置換を拒否する", () => {
  using db = setup();
  db.exec(trialSql);
  const stopped = { ...budget(db), matches: 0, note: "operator stop" };
  setBudget(db, stopped);
  const before = capacity(db);
  db.exec(trialSql);
  assert.deepEqual(capacity(db), before);
  assert.throws(
    () => db.exec("UPDATE admission_capacity SET budget = NULL"),
    /trial budget cannot be null/,
  );
  assert.throws(
    () =>
      db.exec(
        "INSERT OR REPLACE INTO admission_capacity (id, day, starts, budget) VALUES (1, 0, 0, NULL)",
      ),
    /trial budget cannot be null/,
  );
  assert.deepEqual(capacity(db), before);
  db.exec("DELETE FROM admission_capacity WHERE id = 1");
  assert.throws(
    () =>
      db.exec("INSERT INTO admission_capacity (id, day, starts, budget) VALUES (1, 0, 0, NULL)"),
    /trial budget cannot be null/,
  );
  db.exec(trialSql);
  assert.equal(db.prepare("SELECT count(*) AS n FROM admission_capacity").get()?.n, 0);
});

test("移行前から設定済みの予算も上書きしない", () => {
  using db = setup();
  setBudget(db, { day: 10, matches: 0 });
  const before = capacity(db);
  db.exec(trialSql);
  assert.deepEqual(capacity(db), before);
});

test("UTC境界前、当日・未来の予算、巻き戻った呼び出しは書き換えない", async () => {
  using db = setup();
  db.exec(trialSql);
  const day = 20_000;
  setBudget(db, { ...budget(db), day });
  const before = capacity(db);
  const changes = () => Number(db.prepare("SELECT total_changes() AS n").get()!.n);
  const writes = changes();
  const store = sqlite(db);
  await rollTrialBudget(store, day * dayMs - 1);
  await rollTrialBudget(store, day * dayMs);
  await rollTrialBudget(store, (day + 1) * dayMs - 1);
  assert.deepEqual(capacity(db), before);
  assert.equal(changes(), writes);
  await rollTrialBudget(store, (day + 1) * dayMs);
  const rolled = capacity(db);
  assert.equal(budget(db).day, day + 1);
  assert.equal(changes(), writes + 1);
  await rollTrialBudget(store, (day + 1) * dayMs + 1);
  await rollTrialBudget(store, day * dayMs);
  assert.deepEqual(capacity(db), rolled);
  assert.equal(changes(), writes + 1);
  await rollTrialBudget(store, (day + 4) * dayMs);
  assert.equal(budget(db).day, day + 4);
  assert.equal(changes(), writes + 2);
});

test("整数を表す実数表記の日付も既存の受付判定と同じように進める", async () => {
  using db = setup();
  db.exec(trialSql);
  const initial = budget(db);
  for (const expression of ["19999.0", "19999e0"]) {
    const raw = JSON.stringify({ ...initial, day: "placeholder" }).replace(
      '"placeholder"',
      expression,
    );
    db.prepare("UPDATE admission_capacity SET budget = ?").run(raw);
    await rollTrialBudget(sqlite(db), 20_000 * dayMs);
    assert.equal(budget(db).day, 20_000);
    assert.ok(await createCapacity(sqlite(db), 20_000 * dayMs));
  }
});

test("不正・重複・欠落した日付と未来の集計は予算を進めない", async () => {
  using db = setup();
  db.exec(trialSql);
  const store = sqlite(db);
  const now = 20_000 * dayMs;
  const valid = budget(db);
  const rawBudgets = [
    "{",
    "null",
    "[]",
    "{}",
    '{"day":null}',
    '{"day":"19999"}',
    '{"day":-1}',
    '{"day":19999.5}',
    '{"day":1e999}',
    '{"day":19999,"day":20000}',
    '{"day":19999,"\\u0064ay":20000}',
    '{"day":19999,"matches":0,"matches":10}',
    '{"day":19999,"resources":[{"perMatch":0,"perMatch":1000}]}',
  ];
  for (const raw of rawBudgets) {
    db.prepare("UPDATE admission_capacity SET budget = ?").run(raw);
    const before = capacity(db);
    await rollTrialBudget(store, now);
    assert.deepEqual(capacity(db), before, raw);
  }
  setBudget(db, { ...valid, day: 19_999 });
  for (const column of ["day", "next_hand_day"]) {
    db.prepare(`UPDATE admission_capacity SET ${column} = ?`).run(20_001);
    const before = capacity(db);
    await rollTrialBudget(store, now);
    assert.deepEqual(capacity(db), before, column);
    db.prepare(`UPDATE admission_capacity SET ${column} = 0`).run();
  }
});

test("日付以外が不正な予算は更新後も既存の受付判定で拒否される", async () => {
  using db = setup();
  db.exec(trialSql);
  const store = sqlite(db);
  const now = 20_000 * dayMs;
  for (const value of [
    { day: 19_999, matches: -1, tables: 2, resources: [{}] },
    { day: 19_999, matches: 1, tables: 2, resources: [] },
    {
      day: 19_999,
      matches: 1,
      tables: 2,
      resources: [{ remaining: 5, reserved: 0, perMatch: 0, perResume: 0 }],
    },
  ]) {
    setBudget(db, value);
    await rollTrialBudget(store, now);
    assert.equal(await createCapacity(store, now), null);
  }
});

test("不正な現在時刻やD1書き込み障害では更新せず障害を返す", async () => {
  using db = setup();
  db.exec(trialSql);
  const store = sqlite(db);
  setBudget(db, { ...budget(db), day: 19_999 });
  const before = capacity(db);
  for (const now of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(rollTrialBudget(store, now), /invalid time/);
    assert.deepEqual(capacity(db), before);
  }
  db.exec(
    "CREATE TRIGGER fail_trial BEFORE UPDATE OF budget ON admission_capacity BEGIN SELECT RAISE(ABORT, 'write failed'); END",
  );
  await assert.rejects(rollTrialBudget(store, 20_000 * dayMs), /write failed/);
  assert.deepEqual(capacity(db), before);
  assert.equal(await createCapacity(store, 20_000 * dayMs), null);
  db.exec("DROP TRIGGER fail_trial");
  await rollTrialBudget(store, 20_000 * dayMs);
  assert.ok(await createCapacity(store, 20_000 * dayMs));
  db.exec("DELETE FROM admission_capacity");
  await rollTrialBudget(store, 20_001 * dayMs);
  assert.equal(await createCapacity(store, 20_001 * dayMs), null);
});

test("書き込み後の応答消失と再送でも停止値は復活しない", async () => {
  using db = setup();
  db.exec(trialSql);
  const current = { ...budget(db), day: 19_999, matches: 0 };
  setBudget(db, current);
  const store = sqlite(db);
  const lost = {
    prepare(sql: string) {
      const statement = store.prepare(sql);
      return {
        bind(...values: number[]) {
          const bound = statement.bind(...values);
          return {
            async run() {
              await bound.run();
              throw new Error("reply lost");
            },
          };
        },
      };
    },
  } as unknown as D1Database;
  await assert.rejects(rollTrialBudget(lost, 20_000 * dayMs), /reply lost/);
  const committed = capacity(db);
  assert.deepEqual(budget(db), { ...current, day: 20_000 });
  await rollTrialBudget(store, 20_000 * dayMs);
  assert.deepEqual(capacity(db), committed);
  assert.equal(await createCapacity(store, 20_000 * dayMs), null);
});

test("予算変更が日替わり直前に割り込んでも停止値とカウンターを保持する", async () => {
  using db = setup();
  db.exec(trialSql);
  const current = { ...budget(db), day: 19_999 };
  setBudget(db, current);
  const store = sqlite(db);
  const racing = {
    prepare(sql: string) {
      const statement = store.prepare(sql);
      return {
        bind(...values: number[]) {
          const bound = statement.bind(...values);
          return {
            async run() {
              setBudget(db, { ...current, matches: 0, note: "stop" });
              db.exec(
                "UPDATE admission_capacity SET day = 20000, starts = 8, next_hand_day = 20000, next_hands = 7",
              );
              return bound.run();
            },
          };
        },
      };
    },
  } as unknown as D1Database;
  await rollTrialBudget(racing, 20_000 * dayMs);
  assert.deepEqual(budget(db), { ...current, day: 20_000, matches: 0, note: "stop" });
  assert.deepEqual(
    {
      ...db.prepare("SELECT day, starts, next_hand_day, next_hands FROM admission_capacity").get(),
    },
    { day: 20_000, starts: 8, next_hand_day: 20_000, next_hands: 7 },
  );
  assert.equal(await createCapacity(store, 20_000 * dayMs), null);
});

test("別接続から同時に日替わりしても1回しか更新しない", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "trial-budget-"));
  const path = join(dir.path, "accounts.sqlite");
  using db = setup(path);
  db.exec(trialSql);
  setBudget(db, { ...budget(db), day: 19_999 });
  using other = new DatabaseSync(path);
  const changes = (connection: DatabaseSync) =>
    Number(connection.prepare("SELECT total_changes() AS n").get()!.n);
  const before = changes(db) + changes(other);
  await Promise.all([
    rollTrialBudget(sqlite(db), 20_000 * dayMs),
    rollTrialBudget(sqlite(other), 20_000 * dayMs),
    rollTrialBudget(sqlite(db), 20_000 * dayMs),
  ]);
  assert.equal(budget(db).day, 20_000);
  assert.equal(changes(db) + changes(other), before + 1);
});

test("日次10対戦まで受け付け、停止後も次局を制限しない", async () => {
  using db = setup();
  db.exec(trialSql);
  const day = Math.floor(Date.now() / dayMs);
  const now = day * dayMs + 60_000;
  setBudget(db, { ...budget(db), day });
  const store = sqlite(db);
  for (let i = 0; i < 9; i++) {
    const table = await pair(db, now);
    assert.ok(await admitStart(store, ...table.args, now));
    assert.ok(await releaseSeat(store, table.room.reservation));
    assert.ok(await releaseSeat(store, table.seat));
  }
  const tenth = await pair(db, now);
  const eleventh = await pair(db, now);
  assert.ok(await admitStart(store, ...tenth.args, now));
  assert.equal(await admitStart(store, ...eleventh.args, now), false);
  assert.equal(capacity(db).starts, 10);
  setBudget(db, { ...budget(db), matches: 0 });
  for (let i = 1; i <= 30; i++) await reserveNextHand(store, ...tenth.args, i, now);
  assert.equal(capacity(db).next_hands, 30);
  await rollTrialBudget(store, (day + 1) * dayMs);
  assert.equal(budget(db).matches, 0);
  assert.equal(await createCapacity(store, (day + 1) * dayMs), null);
});

test("日替わり後は前日のカウンターを保持しつつ新しい日として開始・次局を計上する", async () => {
  using db = setup();
  db.exec(trialSql);
  const day = Math.floor(Date.now() / dayMs);
  const now = day * dayMs + 60_000;
  const tomorrow = (day + 1) * dayMs;
  setBudget(db, { ...budget(db), day });
  const store = sqlite(db);
  const table = await pair(db, now);
  assert.ok(await admitStart(store, ...table.args, now));
  await reserveNextHand(store, ...table.args, 1, now);
  assert.equal(await createCapacity(store, tomorrow), null);
  const before = capacity(db);
  await rollTrialBudget(store, tomorrow);
  const after = capacity(db);
  assert.deepEqual(
    { ...after, budget: JSON.parse(after.budget as string) },
    {
      ...before,
      budget: { ...JSON.parse(before.budget as string), day: day + 1 },
    },
  );
  assert.ok(await admitStart(store, ...table.args, tomorrow));
  await reserveNextHand(store, ...table.args, 2, tomorrow);
  assert.deepEqual(
    {
      ...db.prepare("SELECT day, starts, next_hand_day, next_hands FROM admission_capacity").get(),
    },
    { day: day + 1, starts: 1, next_hand_day: day + 1, next_hands: 1 },
  );
});

test("待機卓を含む2卓が上限で、空きができれば作成できる", async () => {
  using db = setup();
  db.exec(trialSql);
  const day = Math.floor(Date.now() / dayMs);
  const now = day * dayMs + 60_000;
  setBudget(db, { ...budget(db), day });
  const store = sqlite(db);
  const guests = await Promise.all(["一", "二", "三"].map((name) => createGuest(store, name, now)));
  assert.ok(guests[0] && guests[1] && guests[2]);
  const first = await createRoom(store, guests[0].guest, now);
  const second = await createRoom(store, guests[1].guest, now);
  assert.ok(first && second);
  await assert.rejects(createRoom(store, guests[2].guest, now), CapacityUnavailable);
  assert.ok(await releaseSeat(store, first.reservation));
  assert.ok(await createRoom(store, guests[2].guest, now));
});

test("2資源それぞれの次局費用を新規作成時に差し引く", async () => {
  for (const index of [0, 1]) {
    using db = setup();
    db.exec(trialSql);
    const day = Math.floor(Date.now() / dayMs);
    const now = day * dayMs + 60_000;
    const current = budget(db);
    current.day = day;
    current.resources[1 - index].remaining = 200_000;
    setBudget(db, current);
    db.prepare("UPDATE admission_capacity SET next_hand_day = ?, next_hands = 191").run(day);
    const store = sqlite(db);
    const guest = await createGuest(store, "雀", now);
    assert.ok(guest);
    await assert.rejects(createRoom(store, guest.guest, now), CapacityUnavailable);
    db.exec("UPDATE admission_capacity SET next_hands = 190");
    assert.ok(await createRoom(store, guest.guest, now));
  }
});
