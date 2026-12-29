import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import app from "../index.ts";
import { admitStart, reserveNextHand } from "./admission.ts";
import { finishMatch } from "./finished.ts";
import { authenticateGuest, createGuest, type Guest } from "./guests.ts";
import { respondToRematch } from "./rematch.ts";
import { confirmSeat, createRoom, currentSeat, releaseSeat, reserveSeat } from "./seats.ts";
import { rollTrialBudget } from "./trial-budget.ts";

const dayMs = 86_400_000;

const betaSql = readFileSync("worker/accounts/beta-capacity.sql", "utf8");

function setup(path = ":memory:", applyBeta = true, mockClock = true) {
  const db = new DatabaseSync(path);
  const clock = { now: 20_000 * dayMs };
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
  if (applyBeta) db.exec(betaSql);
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

function capacity(db: DatabaseSync) {
  return { ...db.prepare("SELECT * FROM beta_capacity").get() };
}

async function nextDay(db: DatabaseSync, clock: { now: number }) {
  clock.now += dayMs;
  await rollTrialBudget(sqlite(db) as unknown as D1Database, clock.now);
}

test("SQLiteの実時計で移行当日から新規受付を計上する", () => {
  const before = Math.floor(Date.now() / dayMs);
  const { db } = setup(":memory:", true, false);
  using _close = db;
  const after = Math.floor(Date.now() / dayMs);
  const row = capacity(db);
  assert.ok(typeof row.day === "number" && row.day >= before && row.day <= after);
  assert.equal(row.guest_count, 0);
  assert.equal(row.room_count, 0);
});

test("翌UTC日のゲスト発行は50件までで51件目を拒否する", async () => {
  const { db, clock } = setup();
  using _close = db;
  clock.now += dayMs;
  const store = sqlite(db);
  for (let i = 0; i < 50; i++) assert.ok(await createGuest(store, "雀", clock.now));
  await assert.rejects(createGuest(store, "雀", clock.now), /guest capacity reached/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM players").get()?.n, 50);
});

test("既存試遊DBのデータを保持し、移行当日も新規発行・部屋作成・既存ユーザーの復帰と参加ができる", async () => {
  const { db, clock } = setup(":memory:", false);
  using _close = db;
  const store = sqlite(db);
  const host = await createGuest(store, "東", clock.now);
  const visitor = await createGuest(store, "南", clock.now);
  const another = await createGuest(store, "西", clock.now);
  assert.ok(host && visitor && another);
  const room = await createRoom(store, host.guest, clock.now);
  assert.ok(room && (await confirmSeat(store, room.reservation)));
  const tables = ["players", "sessions", "player_stats", "seat_reservations", "admission_capacity"];
  const before = tables.map((table) => db.prepare(`SELECT * FROM ${table}`).all());
  db.exec(betaSql);
  assert.deepEqual(
    tables.map((table) => db.prepare(`SELECT * FROM ${table}`).all()),
    before,
  );
  assert.deepEqual(capacity(db), {
    id: 1,
    day: 20_000,
    guest_count: 0,
    room_count: 0,
    guest_limit: 50,
    room_limit: 100,
  });
  assert.deepEqual(
    await authenticateGuest(store, host.cookie.split(";")[0], clock.now),
    host.guest,
  );
  const seat = await reserveSeat(
    store,
    visitor.guest,
    room.reservation.roomId,
    { code: room.code },
    clock.now,
  );
  assert.ok(seat && (await confirmSeat(store, seat)));
  assert.ok(await createGuest(store, "北", clock.now));
  assert.ok(await createRoom(store, another.guest, clock.now));
  db.exec(betaSql);
  assert.equal(capacity(db).guest_count, 1);
  assert.equal(capacity(db).room_count, 1);
});

test("UTC日境界と時刻逆転では枠を二重に復活させない", async () => {
  const { db, clock } = setup();
  using _close = db;
  const store = sqlite(db);
  clock.now += dayMs - 1;
  db.exec("UPDATE beta_capacity SET guest_count = 50, room_count = 100");
  await assert.rejects(createGuest(store, "雀", clock.now), /guest capacity reached/);
  clock.now += 1;
  const first = await createGuest(store, "雀", clock.now);
  assert.ok(first);
  const atMidnight = capacity(db);
  assert.equal(atMidnight.day, 20_001);
  assert.equal(atMidnight.guest_count, 1);
  assert.equal(atMidnight.room_count, 0);
  clock.now -= 1;
  await assert.rejects(createGuest(store, "雀", clock.now), /guest capacity reached/);
  assert.deepEqual(capacity(db), atMidnight);
  clock.now += 1;
  assert.ok(await createGuest(store, "雀", clock.now));
  assert.equal(capacity(db).guest_count, 2);
  clock.now += 4 * dayMs;
  assert.ok(await createGuest(store, "雀", clock.now));
  assert.equal(capacity(db).day, 20_005);
  assert.equal(capacity(db).guest_count, 1);
  clock.now -= dayMs;
  await assert.rejects(createGuest(store, "雀", clock.now), /guest capacity reached/);
  assert.equal(capacity(db).guest_count, 1);
  const insertRoom = db.prepare(`INSERT INTO seat_reservations
    (player_id, reservation_id, room_id, seat, expires_at, token_hash, code)
    VALUES (?, 'rollback-room', 'rollback-room', 'A', ?, x'01', '100000')`);
  assert.throws(() => insertRoom.run(first.guest.playerId, clock.now), /room capacity reached/);
  assert.equal(capacity(db).room_count, 0);
  clock.now += dayMs;
  insertRoom.run(first.guest.playerId, clock.now);
  assert.equal(capacity(db).room_count, 1);
});

test("待機室は100件までで、解放しても当日の新設枠は戻らない", async () => {
  const { db, clock } = setup();
  using _close = db;
  await nextDay(db, clock);
  const store = sqlite(db);
  const host = await createGuest(store, "東", clock.now);
  assert.ok(host);
  for (let i = 0; i < 100; i++) {
    const room = await createRoom(store, host.guest, clock.now);
    assert.ok(room);
    assert.ok(await releaseSeat(store, room.reservation));
  }
  assert.equal(capacity(db).room_count, 100);
  assert.equal(capacity(db).guest_count, 1);
  await assert.rejects(createRoom(store, host.guest, clock.now), /room capacity reached/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM seat_reservations").get()?.n, 0);
  await nextDay(db, clock);
  assert.ok(await createRoom(store, host.guest, clock.now));
  assert.equal(capacity(db).room_count, 1);
  assert.equal(capacity(db).guest_count, 0);
});

test("失敗・削除・応答消失後の再送・移行再適用で件数を巻き戻さない", async () => {
  const { db, clock } = setup();
  using _close = db;
  await nextDay(db, clock);
  const store = sqlite(db);
  const first = await createGuest(store, "雀", clock.now);
  assert.ok(first);
  db.exec(`CREATE TRIGGER fail_beta_stats BEFORE INSERT ON player_stats
           BEGIN SELECT RAISE(ABORT, 'stats unavailable'); END`);
  const beforeFailure = capacity(db);
  await assert.rejects(createGuest(store, "雀", clock.now), /stats unavailable/);
  assert.deepEqual(capacity(db), beforeFailure);
  db.exec("DROP TRIGGER fail_beta_stats");
  db.prepare("DELETE FROM players WHERE player_id = ?").run(first.guest.playerId);
  assert.deepEqual(capacity(db), beforeFailure);
  for (let i = 1; i < 49; i++) assert.ok(await createGuest(store, "雀", clock.now));
  const lost = {
    prepare(sql: string) {
      const statement = store.prepare(sql);
      return {
        bind(...values: SQLInputValue[]) {
          const bound = statement.bind(...values);
          return {
            ...bound,
            async run() {
              await bound.run();
              throw new Error("response lost");
            },
          };
        },
      };
    },
  };
  await assert.rejects(createGuest(lost, "雀", clock.now), /response lost/);
  assert.equal(capacity(db).guest_count, 50);
  await assert.rejects(createGuest(store, "雀", clock.now), /guest capacity reached/);
  const beforeReplay = capacity(db);
  db.exec(betaSql);
  assert.deepEqual(capacity(db), beforeReplay);
});

test("予約の衝突・挿入失敗・書込み障害は待機室件数を消費しない", async () => {
  const { db, clock } = setup();
  using _close = db;
  await nextDay(db, clock);
  const store = sqlite(db);
  const first = await createGuest(store, "東", clock.now);
  const second = await createGuest(store, "西", clock.now);
  assert.ok(first && second);
  const room = await createRoom(store, first.guest, clock.now);
  assert.ok(room);
  const before = capacity(db);
  const collision = db.prepare(`INSERT INTO seat_reservations
    (player_id, reservation_id, room_id, seat, expires_at, token_hash, code)
    VALUES (?, 'collision', 'other', 'A', ?, x'1234', ?)
    ON CONFLICT DO NOTHING RETURNING reservation_id`);
  assert.equal(collision.get(second.guest.playerId, clock.now + 1000, room.code), undefined);
  assert.deepEqual(capacity(db), before);
  assert.throws(
    () =>
      db
        .prepare(`INSERT INTO seat_reservations
      (player_id, reservation_id, room_id, seat, expires_at, token_hash, code)
      VALUES (?, 'invalid', 'invalid', 'A', ?, NULL, 'unused')`)
        .run(second.guest.playerId, clock.now),
    /CHECK constraint failed/,
  );
  assert.deepEqual(capacity(db), before);
  db.exec(`CREATE TRIGGER fail_beta_room BEFORE UPDATE ON beta_capacity
           BEGIN SELECT RAISE(ABORT, 'accounting unavailable'); END`);
  await assert.rejects(createRoom(store, second.guest, clock.now), /accounting unavailable/);
  assert.deepEqual(capacity(db), before);
  assert.equal(await currentSeat(store, second.guest.playerId), null);
});

test("同一SQL文で上限を超えた複数行はすべて取り消される", async () => {
  const { db, clock } = setup();
  using _close = db;
  await nextDay(db, clock);
  db.exec("UPDATE beta_capacity SET guest_limit = 1");
  const beforeGuests = capacity(db);
  assert.throws(
    () =>
      db.exec(`INSERT INTO new_guests
      (player_id, nickname, session_id, generation, expires_at, token_hash)
      VALUES ('p1', '雀', 's1', 1, 2000000000000, x'01'),
             ('p2', '雀', 's2', 1, 2000000000000, x'02')`),
    /guest capacity reached/,
  );
  assert.deepEqual(capacity(db), beforeGuests);
  assert.equal(db.prepare("SELECT count(*) AS n FROM players").get()?.n, 0);
  db.exec("UPDATE beta_capacity SET guest_limit = 50, room_limit = 1");
  const store = sqlite(db);
  const first = await createGuest(store, "東", clock.now);
  const second = await createGuest(store, "西", clock.now);
  assert.ok(first && second);
  const beforeRooms = capacity(db);
  assert.throws(
    () =>
      db
        .prepare(`INSERT INTO seat_reservations
      (player_id, reservation_id, room_id, seat, expires_at, token_hash, code)
      VALUES (?, 'a', 'a', 'A', ?, x'01', '000001'),
             (?, 'b', 'b', 'A', ?, x'02', '000002')
      ON CONFLICT DO NOTHING RETURNING reservation_id`)
        .all(first.guest.playerId, clock.now, second.guest.playerId, clock.now),
    /room capacity reached/,
  );
  assert.deepEqual(capacity(db), beforeRooms);
  assert.equal(db.prepare("SELECT count(*) AS n FROM seat_reservations").get()?.n, 0);
  assert.ok(await createRoom(store, first.guest, clock.now));
});

test("待機室の応答消失後は既存予約を二重計上せず、新設なら再び計上する", async () => {
  const { db, clock } = setup();
  using _close = db;
  await nextDay(db, clock);
  const store = sqlite(db);
  const host = await createGuest(store, "東", clock.now);
  assert.ok(host);
  const lost = {
    prepare(sql: string) {
      const statement = store.prepare(sql);
      return {
        bind(...values: SQLInputValue[]) {
          const bound = statement.bind(...values);
          return {
            ...bound,
            async first<T>() {
              const row = await bound.first<T>();
              if (sql.startsWith("INSERT INTO seat_reservations")) throw new Error("response lost");
              return row;
            },
          };
        },
      };
    },
  };
  await assert.rejects(createRoom(lost, host.guest, clock.now), /response lost/);
  assert.equal(capacity(db).room_count, 1);
  assert.equal(await createRoom(store, host.guest, clock.now), null);
  assert.equal(capacity(db).room_count, 1);
  const seat = await currentSeat(store, host.guest.playerId);
  assert.ok(seat && (await releaseSeat(store, seat)));
  assert.ok(await createRoom(store, host.guest, clock.now));
  assert.equal(capacity(db).room_count, 2);
});

test("集計行の異常な欠落は新規発行と新規予約を安全側に拒否する", async () => {
  const { db, clock } = setup();
  using _close = db;
  await nextDay(db, clock);
  const store = sqlite(db);
  const host = await createGuest(store, "東", clock.now);
  assert.ok(host);
  db.exec("DROP TRIGGER beta_capacity_no_delete; DELETE FROM beta_capacity");
  await assert.rejects(createGuest(store, "西", clock.now), /guest capacity reached/);
  await assert.rejects(createRoom(store, host.guest, clock.now), /room capacity reached/);
  assert.equal(await currentSeat(store, host.guest.playerId), null);
});

test("上限0は日をまたいで維持し、再適用・削除・置換・巻戻しで復活しない", async () => {
  const { db, clock } = setup();
  using _close = db;
  db.exec("UPDATE beta_capacity SET guest_count = 1, guest_limit = 0, room_limit = 0");
  await nextDay(db, clock);
  const store = sqlite(db);
  await assert.rejects(createGuest(store, "雀", clock.now), /guest capacity reached/);
  const stopped = capacity(db);
  db.exec(betaSql);
  assert.deepEqual(capacity(db), stopped);
  assert.throws(() => db.exec("DELETE FROM beta_capacity"), /beta capacity cannot be deleted/);
  assert.throws(
    () =>
      db.exec(`INSERT OR REPLACE INTO beta_capacity
      VALUES (1, 20001, 0, 0, 50, 100)`),
    /beta capacity already exists/,
  );
  assert.throws(() => db.exec("UPDATE beta_capacity SET guest_count = 0"), /cannot be reset/);
  assert.throws(() => db.exec("UPDATE beta_capacity SET day = day - 1"), /cannot be reset/);
  assert.throws(() => db.exec("UPDATE beta_capacity SET day = 30000"), /cannot be reset/);
  assert.throws(() => db.exec("UPDATE beta_capacity SET guest_limit = 51"), /CHECK/);
  assert.throws(() => db.exec("UPDATE beta_capacity SET room_limit = -1"), /CHECK/);
  assert.deepEqual(capacity(db), stopped);
  db.exec("UPDATE beta_capacity SET guest_limit = 50");
  assert.ok(await createGuest(store, "雀", clock.now));
  assert.equal(capacity(db).room_limit, 0);
  assert.equal(capacity(db).guest_count, 1);
  await nextDay(db, clock);
  assert.ok(await createGuest(store, "雀", clock.now));
  assert.equal(capacity(db).room_limit, 0);
});

test("一方だけの停止は翌日も維持し、他方の更新で解除されない", async () => {
  const { db, clock } = setup();
  using _close = db;
  await nextDay(db, clock);
  const store = sqlite(db);
  const host = await createGuest(store, "東", clock.now);
  assert.ok(host);
  db.exec("UPDATE beta_capacity SET guest_limit = 0");
  await nextDay(db, clock);
  await assert.rejects(createGuest(store, "西", clock.now), /guest capacity reached/);
  assert.ok(await createRoom(store, host.guest, clock.now));
  assert.equal(capacity(db).guest_count, 0);
  assert.equal(capacity(db).guest_limit, 0);
  assert.equal(capacity(db).room_count, 1);
  db.exec("UPDATE beta_capacity SET guest_limit = 50, room_limit = 0");
  const next = await createGuest(store, "西", clock.now);
  assert.ok(next);
  await assert.rejects(createRoom(store, next.guest, clock.now), /room capacity reached/);
  assert.equal(capacity(db).guest_count, 1);
  assert.equal(capacity(db).room_count, 1);
  assert.equal(capacity(db).room_limit, 0);
});

test("新規停止中も参加・開始・次局・終了・再戦と既存ログインは妨げない", async () => {
  const { db, clock } = setup();
  using _close = db;
  await nextDay(db, clock);
  const store = sqlite(db);
  const host = await createGuest(store, "東", clock.now);
  const visitor = await createGuest(store, "西", clock.now);
  assert.ok(host && visitor);
  const room = await createRoom(store, host.guest, clock.now);
  assert.ok(room && (await confirmSeat(store, room.reservation)));
  db.exec("UPDATE beta_capacity SET guest_limit = 0, room_limit = 0");
  const stopped = capacity(db);
  assert.deepEqual(
    await authenticateGuest(store, visitor.cookie.split(";")[0], clock.now),
    visitor.guest,
  );
  const seat = await reserveSeat(
    store,
    visitor.guest,
    room.reservation.roomId,
    { code: room.code },
    clock.now,
  );
  assert.ok(seat && (await confirmSeat(store, seat)));
  const args = [
    room.reservation.roomId,
    room.reservation.reservationId,
    seat.reservationId,
  ] as const;
  assert.ok(await admitStart(store, ...args, clock.now));
  await reserveNextHand(store, ...args, 1, clock.now);
  assert.equal(db.prepare("SELECT next_hands FROM admission_capacity").get()?.next_hands, 1);
  await finishMatch(
    store,
    room.reservation.roomId,
    "match",
    { A: room.reservation, B: seat },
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
  assert.equal(
    (await respondToRematch(store, host.guest, args[0], "accept", clock.now))?.status,
    "waiting",
  );
  const rematch = await respondToRematch(store, visitor.guest, args[0], "accept", clock.now);
  assert.equal(rematch?.status, "started");
  assert.deepEqual(capacity(db), stopped);
});

test("上限超過はアプリが秘匿された503として返し、Cookieを発行しない", async (t) => {
  const { db, clock } = setup();
  using _close = db;
  t.mock.method(Date, "now", () => clock.now);
  await nextDay(db, clock);
  const store = sqlite(db);
  const host = await createGuest(store, "東", clock.now);
  assert.ok(host);
  db.exec("UPDATE beta_capacity SET guest_limit = 0, room_limit = 0");
  const makeRequest = (path: string, body: unknown, cookie?: string) =>
    new Request(`https://game.example${path}`, {
      method: "POST",
      headers: {
        Origin: "https://game.example",
        "Content-Type": "application/json",
        "X-Chinitsu": "1",
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify(body),
    });
  const env = { DB: store as unknown as D1Database };
  const register = await app.fetch(
    makeRequest("/api/session", { type: "guest", nickname: "雀" }),
    env,
  );
  assert.equal(register.status, 503);
  assert.deepEqual(await register.json(), { error: "capacity" });
  assert.equal(register.headers.get("Set-Cookie"), null);
  const create = await app.fetch(
    makeRequest(
      "/api/room",
      { type: "create", sessionId: host.guest.sessionId },
      host.cookie.split(";")[0],
    ),
    env,
    {} as ExecutionContext,
  );
  assert.equal(create.status, 503);
  assert.deepEqual(await create.json(), { error: "capacity" });
  assert.equal(create.headers.get("Set-Cookie"), null);
});

test("別接続の同時書込みはゲストと待機室の最後の各1枠を共有する", { timeout: 10_000 }, async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "beta-capacity-"));
  const path = join(dir.path, "accounts.sqlite");
  const { db, clock } = setup(path);
  using _close = db;
  await nextDay(db, clock);
  const store = sqlite(db);
  const guests: Guest[] = [];
  for (let i = 0; i < 49; i++) {
    const issued = await createGuest(store, "雀", clock.now);
    assert.ok(issued);
    guests.push(issued.guest);
  }
  for (let i = 0; i < 99; i++) {
    const room = await createRoom(store, guests[0], clock.now);
    assert.ok(room && (await releaseSeat(store, room.reservation)));
  }
  const source = `
    const { DatabaseSync } = require('node:sqlite');
    const { parentPort, workerData } = require('node:worker_threads');
    const db = new DatabaseSync(workerData.path);
    db.exec('PRAGMA busy_timeout = 5000');
    db.function('unixepoch', () => BigInt(workerData.seconds));
    parentPort.postMessage({ ready: true });
    Atomics.wait(new Int32Array(workerData.gate), 0, 0);
    try {
      if (workerData.kind === 'guest') {
        db.prepare(\`INSERT INTO new_guests
          (player_id, nickname, session_id, generation, expires_at, token_hash)
          VALUES (?, '雀', ?, 1, ?, ?)\`)
          .run('candidate-' + workerData.id, 'session-' + workerData.id,
               workerData.now + 100000, Buffer.from([workerData.id]));
      } else {
        db.prepare(\`INSERT INTO seat_reservations
          (player_id, reservation_id, room_id, seat, expires_at, token_hash, code)
          VALUES (?, ?, ?, 'A', ?, ?, ?) ON CONFLICT DO NOTHING RETURNING reservation_id\`)
          .get(workerData.playerId, 'reservation-' + workerData.id, 'room-' + workerData.id,
               workerData.now + 100000, Buffer.from([workerData.id]),
               '90000' + workerData.id);
      }
      parentPort.postMessage({ result: 'ok' });
    } catch (error) {
      parentPort.postMessage({ result: error.message });
    } finally {
      db.close();
    }
  `;
  async function race(kind: "guest" | "room") {
    const gate = new SharedArrayBuffer(4);
    const actors = [1, 2].map((id) => {
      const worker = new Worker(source, {
        eval: true,
        workerData: {
          path,
          gate,
          kind,
          id,
          playerId: guests[id - 1].playerId,
          now: clock.now,
          seconds: clock.now / 1_000,
        },
      });
      let readyResolve!: () => void;
      let resultResolve!: (result: string) => void;
      let readyReject!: (error: Error) => void;
      let resultReject!: (error: Error) => void;
      const ready = new Promise<void>((resolve, reject) => {
        readyResolve = resolve;
        readyReject = reject;
      });
      const result = new Promise<string>((resolve, reject) => {
        resultResolve = resolve;
        resultReject = reject;
      });
      worker.on("message", (message: { ready?: boolean; result?: string }) => {
        if (message.ready) readyResolve();
        if (message.result !== undefined) resultResolve(message.result);
      });
      worker.on("error", (error) => {
        readyReject(error);
        resultReject(error);
      });
      return { worker, ready, result };
    });
    const release = () => {
      Atomics.store(new Int32Array(gate), 0, 1);
      Atomics.notify(new Int32Array(gate), 0);
    };
    try {
      const [, results] = await Promise.all([
        Promise.all(actors.map((actor) => actor.ready)).then(release),
        Promise.all(actors.map((actor) => actor.result)),
      ]);
      return results;
    } finally {
      release();
      await Promise.all(actors.map((actor) => actor.worker.terminate()));
    }
  }
  assert.deepEqual((await race("guest")).sort(), ["guest capacity reached", "ok"]);
  assert.deepEqual((await race("room")).sort(), ["ok", "room capacity reached"]);
  assert.equal(capacity(db).guest_count, 50);
  assert.equal(capacity(db).room_count, 100);
  assert.equal(db.prepare("SELECT count(*) AS n FROM seat_reservations").get()?.n, 1);
});
