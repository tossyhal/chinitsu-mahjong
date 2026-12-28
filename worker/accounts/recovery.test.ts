import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { URL } from "node:url";
import { nextRecoveryBatch } from "./recovery.ts";

function setup(path = ":memory:") {
  const db = new DatabaseSync(path);
  for (const name of ["results", "guests", "seats", "room-mode", "recovery"]) {
    db.exec(readFileSync(new URL(`./${name}.sql`, import.meta.url), "utf8"));
  }
  return db;
}

function sqlite(db: DatabaseSync, options: { loseResponse?: boolean; queries?: string[] } = {}) {
  return {
    prepare(sql: string) {
      options.queries?.push(sql);
      return db.prepare(sql);
    },
    async batch<T = unknown>(statements: ReturnType<DatabaseSync["prepare"]>[]) {
      db.exec("BEGIN IMMEDIATE");
      let results: { results: T[] }[];
      try {
        results = statements.map((statement) => ({
          results: statement.all().map((row) => ({ ...row }) as T),
        }));
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      if (options.loseResponse) throw new Error("response lost");
      return results;
    },
  };
}

function addSeats(db: DatabaseSync, count: number) {
  return Array.from({ length: count }, (_, i) => {
    const playerId = crypto.randomUUID();
    const roomId = crypto.randomUUID();
    const reservationId = crypto.randomUUID();
    db.prepare("INSERT INTO players VALUES (?, '雀', 1)").run(playerId);
    db.prepare(`INSERT INTO seat_reservations
      (player_id, reservation_id, room_id, seat, expires_at, confirmed)
      VALUES (?, ?, ?, 'B', 0, ?)`).run(playerId, reservationId, roomId, i % 2);
    return { roomId, playerId, reservationId };
  });
}

test("T11/T20/T22 未確定と確定済みを最大8席ずつ周回し、空のときは書き込まない", async () => {
  for (const count of [1, 7, 8, 9, 16, 17, 81]) {
    using db = setup();
    const expected = addSeats(db, count);
    const store = sqlite(db);
    for (let round = 0; round < 3; round++) {
      for (let offset = 0; offset < count; offset += 8) {
        assert.deepEqual(await nextRecoveryBatch(store), expected.slice(offset, offset + 8));
      }
    }
    db.exec("DELETE FROM seat_reservations");
    const writes = db.prepare("SELECT total_changes() AS n");
    const before = writes.get();
    assert.deepEqual(await nextRecoveryBatch(store), []);
    assert.deepEqual(writes.get(), before);
  }
});

test("追加が続いても一巡で先頭に戻り、削除や行番号の再利用後は新しい予約IDだけを返す", async () => {
  using db = setup();
  const expected = addSeats(db, 9);
  const store = sqlite(db);
  assert.deepEqual(await nextRecoveryBatch(store), expected.slice(0, 8));
  addSeats(db, 20);
  assert.deepEqual(await nextRecoveryBatch(store), expected.slice(8));
  addSeats(db, 20);
  assert.deepEqual(await nextRecoveryBatch(store), expected.slice(0, 8));
  db.exec("DELETE FROM seat_reservations WHERE rowid >= 8");
  const [replacement] = addSeats(db, 1);
  assert.deepEqual(await nextRecoveryBatch(store), [...expected.slice(0, 7), replacement]);
});

test("T11/T22 カーソル更新失敗は一括で戻し、再試行で同じ席を選ぶ", async () => {
  using db = setup();
  const expected = addSeats(db, 10);
  db.exec(`CREATE TRIGGER fail_cursor BEFORE UPDATE ON recovery_cursor WHEN NEW.last_row > 0
    BEGIN SELECT RAISE(ABORT, 'cursor unavailable'); END`);
  const cursor = db.prepare("SELECT * FROM recovery_cursor");
  const before = cursor.get();
  await assert.rejects(nextRecoveryBatch(sqlite(db)), /cursor unavailable/);
  assert.deepEqual(cursor.get(), before);
  db.exec("DROP TRIGGER fail_cursor");
  assert.deepEqual(await nextRecoveryBatch(sqlite(db)), expected.slice(0, 8));
});

test("T11/T20 応答消失と再起動後も別接続と位置を共有し、失われた席を次の周回で拾う", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "recovery-"));
  const path = join(dir.path, "accounts.sqlite");
  let expected: ReturnType<typeof addSeats>;
  {
    using db = setup(path);
    expected = addSeats(db, 18);
    await assert.rejects(nextRecoveryBatch(sqlite(db, { loseResponse: true })), /response lost/);
  }
  using left = new DatabaseSync(path);
  using right = new DatabaseSync(path);
  const batches = await Promise.all([
    nextRecoveryBatch(sqlite(left)),
    nextRecoveryBatch(sqlite(right)),
  ]);
  assert.deepEqual(batches.flat(), expected.slice(8));
  assert.deepEqual(await nextRecoveryBatch(sqlite(left)), expected.slice(0, 8));
});

test("各ページは全件ソートせず行番号の範囲で取得する", async () => {
  using db = setup();
  const queries: string[] = [];
  await nextRecoveryBatch(sqlite(db, { queries }));
  for (const query of queries) {
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${query}`)
      .all()
      .map((r) => r.detail)
      .join("\n");
    assert.match(
      plan,
      /SEARCH seat_reservations USING INTEGER PRIMARY KEY \(rowid>\? AND rowid<\?\)/,
    );
    assert.doesNotMatch(plan, /TEMP B-TREE/);
  }
});
