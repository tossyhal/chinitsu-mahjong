import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { URL } from "node:url";
import { invalidNotice, releaseInvalid } from "./invalid.ts";

function fixture(db: DatabaseSync) {
  for (const file of ["results", "guests", "seats", "invalid"])
    db.exec(readFileSync(new URL(`./${file}.sql`, import.meta.url), "utf8"));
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

test("T22 解放の途中で失敗しても通知と予約を部分更新しない", async () => {
  using db = new DatabaseSync(":memory:");
  const store = fixture(db);
  db.exec(`CREATE TRIGGER fail BEFORE DELETE ON seat_reservations WHEN OLD.player_id='b'
    BEGIN SELECT RAISE(ABORT,'unavailable'); END`);
  await assert.rejects(releaseInvalid(store, "room", ["ra", "rb"], 100), /unavailable/);
  assert.equal(db.prepare("SELECT count(*) n FROM seat_reservations").get()?.n, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM invalid_notices").get()?.n, 0);
});
