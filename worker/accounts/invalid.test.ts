import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { URL } from "node:url";
import { invalidNotice, releaseInvalid } from "./invalid.ts";

const reasonMigration = readFileSync(new URL("./invalid-reason.sql", import.meta.url), "utf8");

function fixture(db: DatabaseSync, legacy = false) {
  for (const file of ["results", "guests", "seats", "invalid"])
    db.exec(readFileSync(new URL(`./${file}.sql`, import.meta.url), "utf8"));
  if (!legacy) db.exec(reasonMigration);
  db.exec(`INSERT INTO players VALUES ('a','東',1), ('b','西',1);
    INSERT INTO seat_reservations VALUES
      ('a','ra','room','A',1000,1,x'01','000001'),('b','rb','room','B',1000,1,NULL,NULL)`);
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

test("T23 無効確定で両席を解放し、同じ本人・同じ卓に限り30分未満だけ理由を返す", async () => {
  using db = new DatabaseSync(":memory:");
  const store = fixture(db);
  await releaseInvalid(store, "room", ["ra", "rb"], 100);
  assert.equal(db.prepare("SELECT count(*) n FROM seat_reservations").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM result_receipts").get()?.n, 0);
  const expected = { kind: "invalid", reason: "bothMissing", at: 100 };
  for (const player of ["a", "b"]) {
    assert.deepEqual(await invalidNotice(store, player, "room", 1800099), expected);
    assert.equal(await invalidNotice(store, player, "room", 1800100), null);
  }
  assert.equal(await invalidNotice(store, "outsider", "room", 100), null);
  assert.equal(await invalidNotice(store, "a", "other", 100), null);
  db.exec("INSERT INTO seat_reservations VALUES ('a','new','next','A',2000,1,x'02','000002')");
  await releaseInvalid(store, "room", ["ra", "rb"], 200);
  assert.equal(
    db.prepare("SELECT reservation_id FROM seat_reservations").get()?.reservation_id,
    "new",
  );
  assert.deepEqual(await invalidNotice(store, "a", "room", 200), expected);
});

test("T22 サービス障害による無効は両席に障害理由を通知して戦績を残さず解放する", async () => {
  using db = new DatabaseSync(":memory:");
  const store = fixture(db);
  db.exec(`INSERT INTO player_stats (player_id, wins, losses, draws, streak, best_streak)
    VALUES ('a', 1, 2, 3, 0, 1), ('b', 2, 1, 3, 1, 2)`);
  const before = db.prepare("SELECT * FROM player_stats ORDER BY player_id").all();
  await releaseInvalid(store, "room", ["ra", "rb"], 100, "serviceFailure");
  for (const player of ["a", "b"]) {
    const expected = { kind: "invalid", reason: "serviceFailure", at: 100 };
    assert.deepEqual(await invalidNotice(store, player, "room", 100), expected);
    assert.deepEqual(await invalidNotice(store, player, null, 1800099), expected);
    assert.equal(await invalidNotice(store, player, "room", 99), null);
    assert.equal(await invalidNotice(store, player, "room", 1800100), null);
    assert.equal(await invalidNotice(store, player, "other", 100), null);
  }
  assert.equal(await invalidNotice(store, "outsider", "room", 100), null);
  assert.equal(db.prepare("SELECT count(*) n FROM seat_reservations").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM result_receipts").get()?.n, 0);
  assert.deepEqual(db.prepare("SELECT * FROM player_stats ORDER BY player_id").all(), before);
});

test("旧通知の理由を双方切断に移行し、現在の予約と通知の更新を保つ", async () => {
  using db = new DatabaseSync(":memory:");
  const store = fixture(db, true);
  db.exec(`INSERT INTO invalid_notices (player_id, room_id, ended_at)
    VALUES ('a','previous',50), ('b','previous',50)`);
  db.exec(reasonMigration);
  for (const player of ["a", "b"])
    assert.deepEqual(await invalidNotice(store, player, "previous", 50), {
      kind: "invalid",
      reason: "bothMissing",
      at: 50,
    });
  assert.equal(db.prepare("SELECT count(*) n FROM seat_reservations").get()?.n, 2);
  assert.throws(() => db.exec("UPDATE invalid_notices SET reason = 'unknown'"), /CHECK constraint/);
  await releaseInvalid(store, "room", ["ra", "rb"], 100, "serviceFailure");
  for (const player of ["a", "b"]) {
    assert.equal(await invalidNotice(store, player, "previous", 100), null);
    assert.deepEqual(await invalidNotice(store, player, "room", 100), {
      kind: "invalid",
      reason: "serviceFailure",
      at: 100,
    });
  }
  assert.equal(db.prepare("SELECT count(*) n FROM seat_reservations").get()?.n, 0);
});

test("T22 予約IDと卓が一致する席だけを解放し、古い再送は別の席に触れない", async () => {
  using db = new DatabaseSync(":memory:");
  const store = fixture(db);
  db.exec(`INSERT INTO players VALUES ('c','南',1);
    INSERT INTO seat_reservations VALUES ('c','rc','other','A',1000,1,x'02','000002')`);
  await releaseInvalid(store, "room", ["ra", "rc"], 100, "serviceFailure");
  assert.deepEqual(
    db
      .prepare("SELECT player_id, reservation_id FROM seat_reservations ORDER BY player_id")
      .all()
      .map((row) => ({ ...row })),
    [
      { player_id: "b", reservation_id: "rb" },
      { player_id: "c", reservation_id: "rc" },
    ],
  );
  assert.deepEqual(await invalidNotice(store, "a", "room", 100), {
    kind: "invalid",
    reason: "serviceFailure",
    at: 100,
  });
  assert.equal(await invalidNotice(store, "b", null, 100), null);
  assert.equal(await invalidNotice(store, "c", null, 100), null);
  db.exec("INSERT INTO seat_reservations VALUES ('a','new','next','A',2000,1,x'03','000003')");
  await releaseInvalid(store, "room", ["ra", "rc"], 200, "bothMissing");
  assert.deepEqual(
    db
      .prepare("SELECT player_id, reservation_id FROM seat_reservations ORDER BY player_id")
      .all()
      .map((row) => ({ ...row })),
    [
      { player_id: "a", reservation_id: "new" },
      { player_id: "b", reservation_id: "rb" },
      { player_id: "c", reservation_id: "rc" },
    ],
  );
  assert.deepEqual(await invalidNotice(store, "a", "room", 200), {
    kind: "invalid",
    reason: "serviceFailure",
    at: 100,
  });
});

test("T22・T23 解放の途中で失敗しても通知と予約を部分更新せず再送で回復する", async () => {
  for (const reason of ["bothMissing", "serviceFailure"] as const) {
    for (const trigger of [
      "BEFORE INSERT ON invalid_notices WHEN NEW.player_id='b'",
      "BEFORE DELETE ON seat_reservations WHEN OLD.player_id='b'",
    ]) {
      using db = new DatabaseSync(":memory:");
      const store = fixture(db);
      db.exec(`CREATE TRIGGER fail ${trigger} BEGIN SELECT RAISE(ABORT,'unavailable'); END`);
      await assert.rejects(releaseInvalid(store, "room", ["ra", "rb"], 100, reason), /unavailable/);
      assert.equal(db.prepare("SELECT count(*) n FROM seat_reservations").get()?.n, 2);
      assert.equal(db.prepare("SELECT count(*) n FROM invalid_notices").get()?.n, 0);
      db.exec("DROP TRIGGER fail");
      await releaseInvalid(store, "room", ["ra", "rb"], 100, reason);
      assert.equal(db.prepare("SELECT count(*) n FROM seat_reservations").get()?.n, 0);
      for (const player of ["a", "b"])
        assert.deepEqual(await invalidNotice(store, player, "room", 100), {
          kind: "invalid",
          reason,
          at: 100,
        });
    }
  }
});
